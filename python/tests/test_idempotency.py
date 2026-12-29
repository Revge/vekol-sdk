"""Idempotency keys: sent on paid calls, kept across retries, and what the server's answers map to."""

from __future__ import annotations

import asyncio
import io
import re
import time

import pytest

import vekol
from vekol import _core as core

from conftest import fail, make_async_client, make_client, ok
from test_client import AUDIO, _chunk_routes, _done, _paid_calls, _paid_routes

KEY_SHAPE = re.compile(r"^[A-Za-z0-9_\-:.]{8,128}$")
REPLAY = {"Idempotent-Replayed": "true"}


def in_progress(retry_after="0"):
    return fail(409, "Still running", "IDEMPOTENCY_IN_PROGRESS", headers={"Retry-After": retry_after})


def keys(stub, method="POST", path=None):
    return [r.headers.get("idempotency-key") for r in stub.requests if r.method == method and (path is None or r.path == path)]


# ----------------------------------------------------------------- which calls carry a key


def test_every_paid_call_sends_a_fresh_key(stub, client):
    _paid_routes(stub)
    stub.on("PUT", "/v1/dub/j1/lines", ok({"id": "j1", "status": "processing"}))
    for _, call in _paid_calls(client):
        call()
    client.dub.update_lines("j1", [(1, "x")])
    sent = [r.headers.get("idempotency-key") for r in stub.requests]
    assert len(sent) == 14 and all(k and KEY_SHAPE.match(k) for k in sent)
    assert len(set(sent)) == 14  # a new key for every logical call
    assert all(len(k) == 32 for k in sent)

    stub.requests.clear()
    client.spell("x")
    client.spell("x")  # the same input twice is still two calls
    a, b = keys(stub)
    assert a != b


def test_free_and_read_calls_send_no_key(stub, tmp_path):
    c = make_client(stub)
    c._single_upload_limit = 1
    _chunk_routes(stub, "/v1/subtitles", 6)
    stub.on("POST", "/v1/subtitles", ok({"id": "sub_1", "status": "queued"}, status=202))
    stub.on("GET", "/v1/subtitles/sub_1", ok({"id": "sub_1", "status": "done"}))
    stub.on("GET", "/v1/subtitles", ok([]))
    stub.on("GET", "/v1/dub/dub_1", _done(f"{stub.url}/api/dub/dub_1/file?token=T"))
    stub.on("GET", "/api/dub/dub_1/file", (200, {}, b"movie"))
    stub.on("GET", "/v1/dub/dub_1/lines", ok({"editable": True, "revisionsLeft": 9, "lines": []}))
    stub.on("POST", "/v1/stt/realtime", ok({"text": "draft"}))
    stub.on("POST", "/v1/stt/stream/token", ok({"token": "tok_abcdefgh"}))
    stub.on("DELETE", "/v1/dub/dub_1", ok(None))
    c.subtitles.create(b"123456", filename="a.mp3")  # start + chunks + create
    c.subtitles.wait("sub_1")
    c.subtitles.list()
    c.dub.download("dub_1", tmp_path / "o.mp4")
    c.dub.lines("dub_1")
    c.stt.realtime(b"RIFF")
    c.stt.create_stream_token()
    c.dub.delete("dub_1")
    keyed = [(r.method, r.path) for r in stub.requests if "idempotency-key" in r.headers]
    assert keyed == [("POST", "/v1/subtitles")]
    assert len(stub.requests) >= 11
    c.close()


def test_custom_key_is_sent_on_every_paid_method(stub, client):
    _paid_routes(stub)
    stub.on("PUT", "/v1/dub/j1/lines", ok({"id": "j1", "status": "processing"}))
    mine = "order:2026-12-29.a_b-C"
    calls = [
        lambda: client.tts.create("x", idempotency_key=mine),
        lambda: list(client.tts.stream("x", idempotency_key=mine)),
        lambda: client.stt.transcribe(b"RIFF", idempotency_key=mine),
        lambda: client.translate("x", target="ckb", idempotency_key=mine),
        lambda: client.spell("x", idempotency_key=mine),
        lambda: client.grammar("x", idempotency_key=mine),
        lambda: client.ocr(b"PNG", idempotency_key=mine),
        lambda: client.voices.create("n", idempotency_key=mine),
        lambda: client.subtitles.create(b"d", filename="a.mp4", idempotency_key=mine),
        lambda: client.subtitles.create(upload_id="abc123", idempotency_key=mine),
        lambda: client.subtitles.translate("j1", "en", idempotency_key=mine),
        lambda: client.dub.create(b"d", filename="a.mp4", target="ckb", rights_accepted=True, idempotency_key=mine),
        lambda: client.dub.create(upload_id="abc123", target="ckb", rights_accepted=True, idempotency_key=mine),
        lambda: client.dub.update_lines("j1", [(1, "x")], idempotency_key=mine),
    ]
    for call in calls:
        call()
    assert [r.headers.get("idempotency-key") for r in stub.requests] == [mine] * 14


@pytest.mark.parametrize("bad", ["short", "a" * 129, "has space1", "slash/12345", "ünïcödé-key", "line\nbreak1", "", 12345678, b"bytes-key"])
def test_custom_key_is_validated(stub, client, bad):
    calls = [
        lambda: client.tts.create("x", idempotency_key=bad),
        lambda: client.tts.stream("x", idempotency_key=bad),
        lambda: client.stt.transcribe(b"RIFF", idempotency_key=bad),
        lambda: client.translate("x", target="ckb", idempotency_key=bad),
        lambda: client.ocr(b"PNG", idempotency_key=bad),
        lambda: client.voices.create("n", idempotency_key=bad),
        lambda: client.subtitles.translate("j1", "en", idempotency_key=bad),
        lambda: client.dub.update_lines("j1", [(1, "x")], idempotency_key=bad),
        lambda: client.dub.create(b"d", filename="a.mp4", target="ckb", rights_accepted=True, idempotency_key=bad),
    ]
    for call in calls:
        with pytest.raises(ValueError, match="idempotency_key"):
            call()
    client._single_upload_limit = 1  # a chunked upload does not start with a bad key
    with pytest.raises(ValueError, match="idempotency_key"):
        client.subtitles.create(b"123456", filename="a.mp4", idempotency_key=bad)
    assert stub.requests == []


def test_key_shape_limits():
    assert core.idempotency_key("a" * 8) == "a" * 8 and core.idempotency_key("A-z_0:9." * 14 + "ab") is not None
    assert KEY_SHAPE.match(core.idempotency_key(None))
    assert core.idempotency_key(None) != core.idempotency_key(None)


# ------------------------------------------------------------------------------ retries


def test_same_key_on_every_retry_and_retries_are_capped(stub):
    c = make_client(stub, max_retries=3)
    stub.on("POST", "/v1/tts", [fail(502, "gw"), "drop", fail(500, "boom"), AUDIO])
    assert c.tts.create("سڵاو").audio == b"RIFF"
    sent = keys(stub)
    assert len(sent) == 4 and len(set(sent)) == 1

    stub.requests.clear()
    stub.on("POST", "/v1/voices", fail(503, "down"))
    with pytest.raises(vekol.ServerError) as info:
        c.voices.create("n")
    sent = keys(stub)
    assert len(sent) == 4 and len(set(sent)) == 1  # 1 + max_retries, then the error
    assert info.value.idempotency_key == sent[0]

    stub.requests.clear()
    with pytest.raises(vekol.ServerError):
        c.with_options(max_retries=0).voices.create("n")
    assert len(stub.requests) == 1
    c.close()


def test_timeout_then_success_is_one_logical_call(stub):
    c = make_client(stub, timeout=0.2)
    seen = []

    def handler(req):
        seen.append(req.headers["idempotency-key"])
        if len(seen) == 1:
            time.sleep(0.5)  # the first answer is lost to a timeout
        return ok({"result": "done"}, headers=REPLAY if len(seen) > 1 else {})

    stub.on("POST", "/v1/translate", handler)
    r = c.translate("x", target="ckb", idempotency_key="my-own-key-1")
    assert (r.result, r.replayed) == ("done", True)
    assert seen == ["my-own-key-1", "my-own-key-1"]
    c.close()


def test_put_lines_is_retried_with_its_key(stub, client):
    stub.on("PUT", "/v1/dub/j1/lines", [fail(502, "gw"), ok({"id": "j1", "status": "processing"}, headers=REPLAY)])
    job = client.dub.update_lines("j1", [{"id": 1, "text": "x"}])
    assert job.status == "processing" and job.replayed is True
    a, b = keys(stub, "PUT")
    assert a == b and a


def test_4xx_on_a_keyed_call_is_not_retried(stub, client):
    for status in (400, 401, 402, 403, 404, 409, 413, 422):
        stub.requests.clear()
        stub.on("POST", "/v1/spell", [fail(status, "no", "SOMETHING"), ok({"result": "x"})])
        with pytest.raises(vekol.APIStatusError) as info:
            client.spell("x")
        assert len(stub.requests) == 1 and not isinstance(info.value, vekol.IdempotencyError)


def test_in_progress_waits_then_succeeds(stub, monkeypatch):
    c = make_client(stub, max_retries=0)  # waiting for our own first request is not a "retry"
    slept = []
    real_sleep = time.sleep
    monkeypatch.setattr("vekol._sync.client.time.sleep", lambda s: (slept.append(s), real_sleep(0.001))[1])
    stub.on("POST", "/v1/dub", [in_progress("5"), in_progress("5"), ok({"id": "d", "status": "queued"}, status=201, headers=REPLAY)])
    job = c.dub.create(upload_id="abc123", target="ckb", rights_accepted=True)
    assert job.id == "d" and job.replayed is True
    sent = keys(stub)
    assert len(sent) == 3 and len(set(sent)) == 1
    assert slept == [5.0, 5.0]  # what Retry-After asked
    c.close()


def test_in_progress_default_wait_when_no_header(stub, monkeypatch):
    c = make_client(stub)
    slept = []
    monkeypatch.setattr("vekol._sync.client.time.sleep", lambda s: slept.append(s))
    stub.on("POST", "/v1/spell", [fail(409, "Still running", "IDEMPOTENCY_IN_PROGRESS"), ok({"result": "x"})])
    assert c.spell("x").result == "x"
    assert slept == [5.0]
    c.close()


def test_in_progress_gives_up_with_a_clear_error(stub):
    c = make_client(stub)
    c._in_progress_timeout = 0.2
    stub.on("POST", "/v1/subtitles/j1/translate", in_progress("0"))
    started = time.monotonic()
    with pytest.raises(vekol.IdempotencyError, match="still running") as info:
        c.subtitles.translate("j1", "en")
    err = info.value
    assert 0.15 < time.monotonic() - started < 3
    assert (err.status, err.error_code) == (409, "IDEMPOTENCY_IN_PROGRESS")
    sent = keys(stub)
    assert len(sent) > 2 and len(set(sent)) == 1 and err.idempotency_key == sent[0]
    assert vekol.Vekol("vk_test_abcdefghijklmnopqrstuvwx1234")._in_progress_timeout == 60.0
    c.close()


@pytest.mark.parametrize(
    "status,code",
    [(422, "IDEMPOTENCY_KEY_REUSED"), (409, "IDEMPOTENCY_NOT_REPLAYABLE")],
)
def test_final_idempotency_errors(stub, status, code):
    c = make_client(stub, max_retries=3)
    stub.on("POST", "/v1/tts", [fail(status, "No", code), AUDIO])
    with pytest.raises(vekol.IdempotencyError) as info:
        c.tts.create("سڵاو", idempotency_key="reused-key-1")
    err = info.value
    assert (err.status, err.error_code, err.idempotency_key) == (status, code, "reused-key-1")
    assert isinstance(err, vekol.BadRequestError) and isinstance(err, vekol.APIStatusError)
    assert len(stub.requests) == 1  # never retried

    stub.on("POST", "/v1/tts/stream", fail(status, "No", code))
    with pytest.raises(vekol.IdempotencyError):
        with c.tts.stream("سڵاو"):
            pass
    assert len(stub.hits("POST", "/v1/tts/stream")) == 1
    c.close()


def not_replayable():
    return fail(409, "server words", "IDEMPOTENCY_NOT_REPLAYABLE")


def test_lost_audio_after_a_retry_is_explained_plainly(stub):
    """The first attempt finished on the server, its audio was lost; the retry cannot get it back."""
    c = make_client(stub, timeout=0.2, max_retries=3)
    stub.on("POST", "/v1/tts", ["drop", not_replayable(), AUDIO])
    with pytest.raises(vekol.IdempotencyError) as info:
        c.tts.create("سڵاو")
    err = info.value
    assert (err.status, err.error_code) == (409, "IDEMPOTENCY_NOT_REPLAYABLE")
    for phrase in ("first attempt", "was charged", "lost with the connection", "not charged", "new request"):
        assert phrase in err.message and phrase in str(err), phrase
    sent = keys(stub)
    assert len(sent) == 2 and sent[0] == sent[1] == err.idempotency_key  # not retried after the 409

    stub.requests.clear()
    stub.on("POST", "/v1/tts/stream", [fail(504, "gw"), not_replayable(), (200, {}, [b"a"])])
    with pytest.raises(vekol.IdempotencyError, match="first attempt") as info:
        with c.tts.stream("سڵاو"):
            pass
    assert len(stub.requests) == 2

    # The natural next step works: a new call is a new key.
    stub.on("POST", "/v1/tts", AUDIO)
    assert c.tts.create("سڵاو").audio == b"RIFF"
    assert keys(stub, path="/v1/tts")[-1] != sent[0]
    c.close()


def test_not_replayable_on_a_first_attempt_with_a_reused_key(stub, client):
    """The caller sent a key of a call that already completed: say so, without blaming a retry."""
    stub.on("POST", "/v1/tts", not_replayable())
    with pytest.raises(vekol.IdempotencyError) as info:
        client.tts.create("سڵاو", idempotency_key="yesterday-key-1")
    msg = info.value.message
    assert "already completed and was charged" in msg and "Nothing was charged now" in msg
    assert "first attempt" not in msg and "new idempotency key" in msg
    assert len(stub.requests) == 1


def test_plain_409_and_422_are_not_idempotency_errors(stub, client):
    stub.on("POST", "/v1/spell", fail(409, "Conflict", "CONFLICT"))
    stub.on("POST", "/v1/grammar", fail(422, "Invalid", "VALIDATION_ERROR"))
    for call in (lambda: client.spell("x"), lambda: client.grammar("x")):
        with pytest.raises(vekol.BadRequestError) as info:
            call()
        assert type(info.value) is vekol.BadRequestError


# ----------------------------------------------------------------------------- replayed


def test_replayed_is_surfaced_on_results(stub, client):
    _paid_routes(stub)
    results = [call() for _, call in _paid_calls(client) if _ != "/v1/tts/stream"]
    assert all(r.replayed is False for r in results)

    stub.on("POST", "/v1/tts", (200, {"Content-Type": "audio/wav", **REPLAY}, b"RIFF"))
    stub.on("POST", "/v1/tts/stream", (200, {"Content-Type": "audio/mpeg", **REPLAY}, [b"a"]))
    stub.on("POST", "/v1/stt", ok({"text": "t", "durationMs": 1}, headers=REPLAY))
    for path in ("/v1/translate", "/v1/spell", "/v1/grammar", "/v1/ocr"):
        stub.on("POST", path, ok({"result": "r"}, headers=REPLAY))
    stub.on("POST", "/v1/voices", ok({"id": 1, "name": "n", "type": "design"}, status=201, headers=REPLAY))
    stub.on("POST", "/v1/subtitles", ok({"id": "s", "status": "queued"}, status=202, headers=REPLAY))
    stub.on("POST", "/v1/subtitles/j1/translate", ok({"id": "s", "status": "done"}, status=202, headers=REPLAY))
    stub.on("POST", "/v1/dub", ok({"id": "d", "status": "queued"}, status=201, headers=REPLAY))
    results = [call() for _, call in _paid_calls(client) if _ != "/v1/tts/stream"]
    assert len(results) == 12 and all(r.replayed is True for r in results)
    with client.tts.stream("x") as s:
        assert s.replayed is True
    stub.on("GET", "/v1/dub/d", ok({"id": "d", "status": "done"}))
    assert client.dub.get("d").replayed is False


# ------------------------------------------------------------------------------ uploads


class OneWay(io.RawIOBase):
    """A stream that can only be read forward (a pipe, a socket)."""

    def __init__(self, data: bytes) -> None:
        self._d = io.BytesIO(data)

    def readable(self) -> bool:
        return True

    def seekable(self) -> bool:
        return False

    def read(self, n: int = -1) -> bytes:
        return self._d.read(n)


def test_one_way_stream_is_held_and_resent_byte_for_byte(stub, client):
    """A one-way stream is read into memory once, so a retry sends the SAME bytes."""
    payload = b"RIFF" + bytes(range(256)) * 20
    stub.on("POST", "/v1/stt", [fail(502, "gw"), ok({"text": "ok", "durationMs": 1})])
    assert client.stt.transcribe(OneWay(payload), filename="a.wav").text == "ok"
    first, second = stub.hits("POST", "/v1/stt")
    assert payload in first.body and payload in second.body
    assert first.headers["content-length"] == second.headers["content-length"]
    assert first.headers["idempotency-key"] == second.headers["idempotency-key"]


class NoRewind(io.BytesIO):
    """Seekable at first, then the source goes away (a closed handle, a rotated file)."""

    gone = False

    def seek(self, pos: int, whence: int = 0) -> int:
        if self.gone:
            raise OSError("cannot rewind")
        return super().seek(pos, whence)


def test_upload_that_cannot_be_replayed_is_not_retried(stub, client):
    source = NoRewind(b"RIFF" + b"x" * 500)

    def first(req):
        source.gone = True  # after the first attempt the bytes can no longer be read again
        return fail(502, "gateway")

    stub.on("POST", "/v1/stt", [first, ok({"text": "second", "durationMs": 1})])
    with pytest.raises(vekol.ServerError, match="gateway") as info:
        client.stt.transcribe(source, filename="a.wav")
    assert len(stub.hits("POST", "/v1/stt")) == 1  # the same bytes could not be sent again
    assert info.value.idempotency_key == stub.requests[0].headers["idempotency-key"]


def test_changed_file_is_refused_by_the_server_not_hidden(stub, client, tmp_path):
    f = tmp_path / "a.mp4"
    f.write_bytes(b"one")
    stub.on("POST", "/v1/dub", fail(422, "Key used for another request", "IDEMPOTENCY_KEY_REUSED"))
    with pytest.raises(vekol.IdempotencyError):
        client.dub.create(f, target="ckb", rights_accepted=True, idempotency_key="same-key-123")
    assert len(stub.requests) == 1


# --------------------------------------------------------------------------- tts stream


def test_tts_stream_retries_only_before_the_first_byte(stub):
    c = make_client(stub, max_retries=2)
    stub.on("POST", "/v1/tts/stream", [fail(502, "gw"), "drop", (200, {"Content-Type": "audio/mpeg"}, [b"one", b"two"])])
    stream = c.tts.stream("سڵاو")
    with stream as s:
        assert b"".join(s) == b"onetwo"
    sent = keys(stub)
    assert len(sent) == 3 and len(set(sent)) == 1

    stub.requests.clear()
    stub.on("POST", "/v1/tts/stream", [(200, {"Content-Type": "audio/mpeg"}, [b"first", "cut"]), (200, {}, [b"again"])])
    got = []
    with pytest.raises(vekol.APIConnectionError):
        with c.tts.stream("سڵاو") as s:
            for chunk in s:
                got.append(chunk)
    assert got == [b"first"] and len(stub.requests) == 1  # audio already handed over: no retry
    c.close()


# -------------------------------------------------------------------------------- async


def test_async_idempotency(stub):
    stub.on("POST", "/v1/translate", [fail(502, "gw"), "drop", ok({"result": "x"}, headers=REPLAY)])
    stub.on("POST", "/v1/spell", [in_progress("0"), ok({"result": "y"})])
    stub.on("POST", "/v1/grammar", fail(422, "No", "IDEMPOTENCY_KEY_REUSED"))
    stub.on("POST", "/v1/tts", ["drop", fail(409, "x", "IDEMPOTENCY_NOT_REPLAYABLE")])
    stub.on("POST", "/v1/tts/stream", [fail(500, "boom"), (200, {"Content-Type": "audio/mpeg", **REPLAY}, [b"a", b"b"])])
    stub.on("POST", "/v1/stt", [fail(502, "gw"), ok({"text": "ok", "durationMs": 1})])
    stub.on("POST", "/v1/stt/stream/token", [fail(500, "boom"), ok({"token": "tok_abcdefgh"})])
    stub.on("GET", "/v1/dub", ok([]))

    async def run():
        async with make_async_client(stub) as c:
            r = await c.translate("x", target="ckb")
            assert (r.result, r.replayed) == ("x", True)
            assert (await c.spell("x", idempotency_key="custom-key-99")).result == "y"
            with pytest.raises(vekol.IdempotencyError) as info:
                await c.grammar("x")
            assert info.value.error_code == "IDEMPOTENCY_KEY_REUSED"
            async with c.tts.stream("سڵاو") as s:
                assert s.replayed is True
                assert b"".join([chunk async for chunk in s]) == b"ab"
            assert (await c.stt.transcribe(OneWay(b"RIFFdata"), filename="a.wav")).text == "ok"
            with pytest.raises(vekol.ServerError):
                await c.stt.create_stream_token()
            await c.dub.list()
            with pytest.raises(vekol.IdempotencyError, match="lost with the connection"):
                await c.tts.create("سڵاو")
            with pytest.raises(ValueError, match="idempotency_key"):
                await c.spell("x", idempotency_key="bad key")

            c._in_progress_timeout = 0.15
            stub.on("POST", "/v1/voices", in_progress("0"))
            with pytest.raises(vekol.IdempotencyError, match="still running"):
                await c.voices.create("n")

    asyncio.run(run())
    t = keys(stub, path="/v1/translate")
    assert len(t) == 3 and len(set(t)) == 1
    assert keys(stub, path="/v1/spell") == ["custom-key-99", "custom-key-99"]
    assert len(keys(stub, path="/v1/grammar")) == 1
    s = keys(stub, path="/v1/tts/stream")
    assert len(s) == 2 and s[0] == s[1]
    a, b = keys(stub, path="/v1/stt")
    assert a == b
    assert keys(stub, path="/v1/stt/stream/token") == [None]
    assert keys(stub, "GET") == [None]
