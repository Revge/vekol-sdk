"""Live speech-to-text against a tiny local WebSocket server."""

from __future__ import annotations

import asyncio
import builtins
import http
import json
import threading
from typing import Any, Callable, Dict, List, Optional

import pytest

import vekol
from vekol import _core as core

from conftest import KEY, fail, ok

websockets = pytest.importorskip("websockets")
from websockets.datastructures import Headers  # noqa: E402
from websockets.http11 import Response  # noqa: E402
from websockets.sync.server import serve  # noqa: E402


class WSStub:
    def __init__(self) -> None:
        self.script: Callable[[Any, "WSStub"], None] = lambda ws, stub: None
        self.refuse: Optional[Response] = None
        self.handshakes: List[Dict[str, Any]] = []
        self.received: List[Any] = []

        def process_request(conn: Any, request: Any) -> Optional[Response]:
            self.handshakes.append({"path": request.path, "headers": {k.lower(): v for k, v in request.headers.raw_items()}})
            return self.refuse

        def handler(ws: Any) -> None:
            self.script(ws, self)

        self.server = serve(handler, "127.0.0.1", 0, process_request=process_request)
        self.port = self.server.socket.getsockname()[1]
        self.url = f"http://127.0.0.1:{self.port}"
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def close(self) -> None:
        self.server.shutdown()


@pytest.fixture()
def ws():
    s = WSStub()
    yield s
    s.close()


def send(ws: Any, **msg: Any) -> None:
    ws.send(json.dumps(msg))


def full_session(ws: Any, stub: WSStub) -> None:
    send(ws, type="ready", sessionId="s_1", sampleRate=16000, language="ckb", maxSeconds=3600)
    send(ws, type="credits", charged=5, balance=4995)
    for message in ws:
        stub.received.append(message)
        if isinstance(message, bytes):
            send(ws, type="partial", utterance=1, text="سڵاو")
            continue
        kind = json.loads(message)["type"]
        if kind == "commit":
            send(ws, type="final", utterance=1, text="سڵاو، ئەمە ڤەکۆڵە.", start=1.24, end=4.9)
            send(ws, type="some_future_message", x=1)  # unknown types are skipped
        elif kind == "end":
            send(ws, type="error", code="transcription_failed", message="one phrase lost")
            send(ws, type="closed", seconds=4.9, credits=5)
            return


def test_live_session_events_sync(ws):
    ws.script = full_session
    client = vekol.Vekol(KEY, base_url=ws.url)
    with client.stt.stream(language="ckb", partials=True, silence_ms=600) as session:
        assert KEY not in repr(session)
        first = session.receive(timeout=5)
        assert first == vekol.ReadyEvent("s_1", 16000, "ckb", 3600) and first.type == "ready"
        assert session.session_id == "s_1"
        session.send_audio(b"\x01\x00" * 1600)
        session.send_audio(bytearray(b"\x02\x00" * 40000))  # 80 KB → split into frames ≤ 32 KB
        session.commit()
        session.end()
        events = list(session)
    assert [e.type for e in events] == ["credits", "partial", "partial", "partial", "partial", "final", "error", "closed"]
    assert events[0] == vekol.CreditsEvent(5, 4995)
    assert events[1] == vekol.PartialEvent(1, "سڵاو")
    assert events[5] == vekol.FinalEvent(1, "سڵاو، ئەمە ڤەکۆڵە.", 1.24, 4.9)
    assert events[6].code == "transcription_failed" and events[6].fatal is False
    assert events[7] == vekol.ClosedEvent(4.9, 5)
    assert session.receive() is None and session.close_code == 1000

    frames = [m for m in ws.received if isinstance(m, bytes)]
    assert [len(f) for f in frames] == [3200, 32768, 32768, 14464]
    assert [json.loads(m) for m in ws.received if isinstance(m, str)] == [{"type": "commit"}, {"type": "end"}]

    shake = ws.handshakes[0]
    assert shake["headers"]["authorization"] == f"Bearer {KEY}"
    assert shake["path"] == "/v1/stt/stream?language=ckb&partials=true&silence_ms=600"
    assert KEY not in shake["path"]
    assert shake["headers"]["user-agent"].startswith("vekol-python/")
    client.close()


def test_token_mode_sends_no_key(ws):
    ws.script = lambda sock, stub: send(sock, type="closed", seconds=0, credits=0)
    client = vekol.Vekol(KEY, base_url=ws.url)
    with client.stt.stream(token="tok_abcdefgh12345") as session:
        assert [e.type for e in session] == ["closed"]
    shake = ws.handshakes[0]
    assert "authorization" not in shake["headers"] and "x-api-key" not in shake["headers"]
    assert shake["path"] == "/v1/stt/stream?token=tok_abcdefgh12345"
    assert "tok_abcdefgh12345" not in repr(session) and "token=***" in repr(session)
    client.close()


@pytest.mark.parametrize(
    "status,body,cls",
    [
        (401, {"success": False, "message": "Invalid API key", "errorCode": "UNAUTHORIZED"}, vekol.AuthenticationError),
        (403, {"success": False, "message": "scope"}, vekol.PermissionDeniedError),
        (429, {"success": False, "message": "too many sessions"}, vekol.RateLimitError),
        (503, {"success": False, "warming": True, "message": "warming"}, vekol.EngineWarmingError),
        (302, {}, vekol.UnexpectedRedirectError),
    ],
)
def test_refused_handshake_maps_to_errors(ws, stub, status, body, cls):
    headers = Headers({"Content-Type": "application/json"})
    if status == 302:
        stub.on("GET", "/v1/stt/stream", ok({}))
        headers["Location"] = stub.url.replace("http", "ws") + "/v1/stt/stream"
    ws.refuse = Response(status, http.HTTPStatus(status).phrase, headers, json.dumps(body).encode())

    client = vekol.Vekol(KEY, base_url=ws.url)
    with pytest.raises(cls) as info:
        client.stt.stream().connect()
    assert info.value.status == status and KEY not in str(info.value)

    async def run():
        async with vekol.AsyncVekol(KEY, base_url=ws.url) as c:
            with pytest.raises(cls):
                await c.stt.stream().connect()

    asyncio.run(run())
    assert len(ws.handshakes) == 2  # one each: a refusal (or redirect) is not retried or followed
    assert stub.requests == []
    client.close()


@pytest.mark.parametrize("bad", ["not json", "[1,2]", '"text"', '{"no":"type"}', '{"type": 5}', b"\x00\x01"])
def test_malformed_server_messages_are_rejected(ws, bad):
    ws.script = lambda sock, stub: (sock.send(bad), sock.recv())
    client = vekol.Vekol(KEY, base_url=ws.url)
    with client.stt.stream() as session:
        with pytest.raises(vekol.APIResponseValidationError):
            session.receive(timeout=5)
        assert session.receive() is None  # the session is over after a protocol violation
    client.close()


def test_oversized_server_message_is_refused(ws, monkeypatch):
    monkeypatch.setattr(core, "WS_MAX_MESSAGE_BYTES", 1024)
    ws.script = lambda sock, stub: (send(sock, type="partial", utterance=1, text="x" * 5000), sock.recv())
    client = vekol.Vekol(KEY, base_url=ws.url)
    with client.stt.stream() as session:
        with pytest.raises(vekol.APIConnectionError):
            session.receive(timeout=5)
    client.close()


@pytest.mark.parametrize("code,word", [(1001, "restarting"), (1011, "server error"), (4402, "credits"), (4503, "warming")])
def test_abnormal_close_raises(ws, code, word):
    def script(sock: Any, stub: WSStub) -> None:
        send(sock, type="ready", sessionId="s", sampleRate=16000, language="ckb", maxSeconds=3600)
        sock.close(code)

    ws.script = script
    client = vekol.Vekol(KEY, base_url=ws.url)
    with client.stt.stream() as session:
        assert session.receive(timeout=5).type == "ready"
        with pytest.raises(vekol.APIConnectionError, match=word):
            session.receive(timeout=5)
        assert session.close_code == code
    client.close()


def test_fatal_error_event_then_close_ends_iteration_quietly(ws):
    def script(sock: Any, stub: WSStub) -> None:
        send(sock, type="error", code="insufficient_credits", message="Not enough credits")
        sock.close(4402)

    ws.script = script
    client = vekol.Vekol(KEY, base_url=ws.url)
    with client.stt.stream() as session:
        events = list(session)
    assert len(events) == 1 and events[0].fatal and events[0].code == "insufficient_credits"
    assert session.close_code == 4402
    client.close()


def test_receive_timeout_and_use_before_open(ws):
    ws.script = lambda sock, stub: sock.recv()
    client = vekol.Vekol(KEY, base_url=ws.url)
    session = client.stt.stream()
    with pytest.raises(vekol.VekolError, match="not open"):
        session.send_audio(b"\0\0")
    with pytest.raises(vekol.VekolError, match="not open"):
        session.receive()
    with session:
        with pytest.raises(vekol.APITimeoutError):
            session.receive(timeout=0.1)
        with pytest.raises(TypeError):
            session.send_audio("text")  # type: ignore[arg-type]
    client.close()


def test_stream_argument_validation():
    client = vekol.Vekol(KEY, base_url="http://127.0.0.1:9")
    for kwargs in ({"silence_ms": 100}, {"silence_ms": 5000}, {"silence_ms": True}, {"language": "ckb&token=x"},
                   {"token": "a b"}, {"token": "x&y=1aaaaaaa"}, {"token": ""}):
        with pytest.raises(ValueError):
            client.stt.stream(**kwargs)
    s = client.stt.stream(language="en", partials=False)
    assert s._url == "ws://127.0.0.1:9/v1/stt/stream?language=en&partials=false"
    assert vekol.Vekol(KEY).stt.stream()._url == "wss://api.vekol.krd/v1/stt/stream"
    client.close()


def test_live_session_async(ws):
    ws.script = full_session

    async def run() -> List[Any]:
        async with vekol.AsyncVekol(KEY, base_url=ws.url) as client:
            async with client.stt.stream(language="ckb") as session:
                ready = await session.receive(timeout=5)
                assert ready is not None and ready.type == "ready"

                async def talk() -> None:
                    await session.send_audio(b"\x01\x00" * 1600)
                    await session.commit()
                    await session.end()

                task = asyncio.ensure_future(talk())
                events = [event async for event in session]
                await task
                return events

    events = asyncio.run(run())
    assert [e.type for e in events] == ["credits", "partial", "final", "error", "closed"]
    assert ws.handshakes[0]["headers"]["authorization"] == f"Bearer {KEY}"


def test_create_stream_token(stub):
    stub.on("POST", "/v1/stt/stream/token", ok({"token": "tok_SECRETSECRET", "expiresIn": 60, "url": "wss://api.vekol.krd/v1/stt/stream"}))
    client = vekol.Vekol(KEY, base_url=stub.url)
    token = client.stt.create_stream_token()
    assert (token.token, token.expires_in, token.url) == ("tok_SECRETSECRET", 60, "wss://api.vekol.krd/v1/stt/stream")
    assert "tok_SECRETSECRET" not in repr(token)
    assert stub.requests[0].body == b""
    stub.on("POST", "/v1/stt/stream/token", [fail(500, "boom"), ok({"token": "t"})])
    with pytest.raises(vekol.ServerError):  # a token is single-use: minting is not repeated blindly
        client.stt.create_stream_token()
    client.close()


def test_missing_websockets_gives_a_clear_error(monkeypatch):
    real_import = builtins.__import__

    def fake_import(name: str, *args: Any, **kwargs: Any) -> Any:
        if name.startswith("websockets"):
            raise ImportError("No module named 'websockets'")
        return real_import(name, *args, **kwargs)

    monkeypatch.setattr(builtins, "__import__", fake_import)
    client = vekol.Vekol(KEY, base_url="http://127.0.0.1:9")
    with pytest.raises(vekol.MissingDependencyError, match=r"vekol\[realtime\]") as info:
        client.stt.stream().connect()
    assert isinstance(info.value, ImportError)

    async def run() -> None:
        async with vekol.AsyncVekol(KEY, base_url="http://127.0.0.1:9") as c:
            with pytest.raises(vekol.MissingDependencyError):
                await c.stt.stream().connect()

    asyncio.run(run())
    client.close()


def test_parse_stream_event_is_defensive():
    parse = core.parse_stream_event
    assert parse('{"type":"future"}') is None
    assert parse('{"type":"partial","utterance":"x","text":7}') == vekol.PartialEvent(0, "")
    assert parse('{"type":"final","utterance":2,"text":"a","start":"1","end":null}') == vekol.FinalEvent(2, "a", 0.0, 0.0)
    leaked = parse(json.dumps({"type": "error", "code": "bad_message", "message": f"key {KEY}"}))
    assert KEY not in leaked.message and leaked.fatal
    for bad in ("", "null", "1", "{", b"{}"):
        with pytest.raises(vekol.APIResponseValidationError):
            parse(bad)
