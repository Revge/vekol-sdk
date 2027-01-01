from __future__ import annotations

import asyncio
import io
import pickle
import socket
import subprocess
import sys
import time
from pathlib import Path

import pytest

import vekol
from vekol import _core as core

from conftest import KEY, fail, make_async_client, make_client, ok

CREDITS = {"X-Vekol-Credits-Charged": "3", "X-Vekol-Credits-Balance": "4997"}


# ------------------------------------------------------------ construction / secrets


def test_refuses_to_construct_without_key(monkeypatch):
    monkeypatch.delenv("VEKOL_API_KEY", raising=False)
    with pytest.raises(vekol.VekolError):
        vekol.Vekol()
    with pytest.raises(vekol.VekolError):
        vekol.Vekol("   ")
    with pytest.raises(vekol.VekolError):
        vekol.Vekol("vk_live_abc\r\nX-Injected: 1")


def test_key_from_environment(monkeypatch):
    monkeypatch.setenv("VEKOL_API_KEY", KEY)
    c = vekol.Vekol()
    assert c._api_key == KEY
    c.close()


def test_key_is_masked_in_repr_and_str():
    c = vekol.Vekol(KEY)
    for text in (repr(c), str(c), repr(c.tts), repr(c.stt.stream)):
        assert KEY not in text
        assert KEY[8:-4] not in text
    assert "vk_test_…ABCD" in repr(c)
    with pytest.raises(TypeError):
        pickle.dumps(c)
    c.close()


def test_mask_key_never_shows_short_keys():
    assert core.mask_key("short") == "…"
    assert core.mask_key("vk_live_" + "a" * 30 + "wxyz") == "vk_live_…wxyz"


@pytest.mark.parametrize(
    "url",
    [
        "http://api.vekol.krd",
        "http://example.com",
        "http://localhost.evil.com",
        "http://127.0.0.1.evil.com",
        "ftp://api.vekol.krd",
        "https://user:pw@api.vekol.krd",
        "https://api.vekol.krd?x=1",
        "api.vekol.krd",
        "https://",
    ],
)
def test_base_url_must_be_https(url):
    with pytest.raises(vekol.VekolError):
        vekol.Vekol(KEY, base_url=url)


@pytest.mark.parametrize("url", ["https://api.vekol.krd/", "http://localhost:8080", "http://127.0.0.1:1", "http://[::1]:9"])
def test_base_url_accepted(url):
    c = vekol.Vekol(KEY, base_url=url)
    assert not c.base_url.endswith("/")
    c.close()


def test_no_verify_or_http_client_switch():
    for forbidden in ("verify", "http_client", "transport", "follow_redirects"):
        with pytest.raises(TypeError):
            vekol.Vekol(KEY, **{forbidden: False})
    c = vekol.Vekol(KEY)
    assert c._http.follow_redirects is False
    with pytest.raises(TypeError):
        c.with_options(base_url="https://elsewhere.example")
    c.close()


# ------------------------------------------------------------------ envelope + credits


def test_translate_envelope_and_credit_headers(stub, client):
    stub.on("POST", "/v1/translate", ok({"result": "سڵاو"}, headers=CREDITS))
    r = client.translate("Hello", target="ckb")
    assert isinstance(r, vekol.TextResult)
    assert (r.result, str(r), r.credits_charged, r.credits_balance) == ("سڵاو", "سڵاو", 3, 4997)
    req = stub.requests[0]
    assert req.headers["authorization"] == f"Bearer {KEY}"
    assert req.json() == {"text": "Hello", "target": "ckb"}
    assert req.headers["user-agent"].startswith("vekol-python/")


def test_spell_grammar_ocr_stt_voices(stub, client, tmp_path):
    stub.on("POST", "/v1/spell", ok({"result": "a"}))
    stub.on("POST", "/v1/grammar", ok({"result": "b"}))
    stub.on("POST", "/v1/ocr", ok({"result": "c"}, headers=CREDITS))
    stub.on("POST", "/v1/stt", ok({"text": "سڵاو", "durationMs": 812}, headers=CREDITS))
    stub.on("POST", "/v1/stt/realtime", ok({"text": "draft", "durationMs": 40}))
    stub.on("POST", "/v1/voices", ok({"id": 42, "name": "Narrator", "type": "design"}, status=201, headers=CREDITS))

    assert client.spell("x").result == "a"
    assert client.grammar("x").credits_charged is None
    assert client.ocr(b"\x89PNG....", filename="page.png").result == "c"
    ocr = stub.hits("POST", "/v1/ocr")[0]
    assert b'name="image"; filename="page.png"' in ocr.body and b"image/png" in ocr.body

    audio = tmp_path / "clip.mp3"
    audio.write_bytes(b"ID3" + b"\0" * 100)
    t = client.stt.transcribe(audio, language="ar")
    assert (t.text, t.duration_ms, t.credits_charged) == ("سڵاو", 812, 3)
    stt = stub.hits("POST", "/v1/stt")[0]
    assert b'name="audio"; filename="clip.mp3"' in stt.body
    assert b'name="language"\r\n\r\nar' in stt.body

    with open(audio, "rb") as fh:
        assert client.stt.transcribe(fh).text == "سڵاو"
        assert not fh.closed  # the caller's file object is never closed
    assert client.stt.transcribe(io.BytesIO(b"RIFFdata")).text == "سڵاو"
    assert client.stt.realtime(b"RIFFdata").text == "draft"

    v = client.voices.create("Narrator", gender="female")
    assert (v.id, v.name, v.type, v.credits_charged) == (42, "Narrator", "design", 3)
    assert stub.hits("POST", "/v1/voices")[0].json() == {"name": "Narrator", "gender": "female"}


@pytest.mark.parametrize("body", [b"not json", b"[]", b'{"success":true}', b'{"data":{"result":"x"}}', b'"str"'])
def test_bad_envelope_is_rejected(stub, client, body):
    stub.on("POST", "/v1/spell", (200, {"Content-Type": "application/json"}, body))
    with pytest.raises(vekol.APIResponseValidationError):
        client.spell("x")


def test_success_false_with_200_is_an_error(stub, client):
    stub.on("POST", "/v1/spell", (200, {}, {"success": False, "message": "odd"}))
    with pytest.raises(vekol.APIStatusError, match="odd"):
        client.spell("x")


def test_oversized_answer_is_refused(stub, client, monkeypatch):
    monkeypatch.setattr(core, "MAX_JSON_BYTES", 64)
    stub.on("GET", "/v1/dub", ok([{"id": "x" * 500}]))
    with pytest.raises(vekol.APIResponseValidationError):
        client._request("GET", "/v1/dub", cap=64)


# ----------------------------------------------------------------------- error mapping


@pytest.mark.parametrize(
    "status,code,cls",
    [
        (400, "BAD_REQUEST", vekol.BadRequestError),
        (401, "UNAUTHORIZED", vekol.AuthenticationError),
        (402, "INSUFFICIENT_CREDITS", vekol.InsufficientCreditsError),
        (403, "FORBIDDEN", vekol.PermissionDeniedError),
        (404, "NOT_FOUND", vekol.NotFoundError),
        (409, "CONFLICT", vekol.BadRequestError),
        (413, "PAYLOAD_TOO_LARGE", vekol.BadRequestError),
        (422, "VALIDATION_ERROR", vekol.BadRequestError),
        (500, "INTERNAL_SERVER_ERROR", vekol.ServerError),
        (502, None, vekol.ServerError),
        (503, None, vekol.ServerError),
    ],
)
def test_error_mapping(stub, client, status, code, cls):
    stub.on("POST", "/v1/translate", fail(status, "Explained", code))
    with pytest.raises(cls) as info:
        client.translate("x", target="ckb")
    err = info.value
    assert type(err) is cls and isinstance(err, vekol.APIStatusError) and isinstance(err, vekol.VekolError)
    assert (err.status, err.error_code, err.message, err.method) == (status, code, "Explained", "POST")
    assert err.url == stub.url + "/v1/translate"
    assert KEY not in str(err) and KEY not in repr(err)


def test_non_json_error_body(stub, client):
    stub.on("POST", "/v1/spell", (502, {"Content-Type": "text/html"}, b"<html>Bad gateway</html>"))
    with pytest.raises(vekol.ServerError) as info:
        client.spell("x")
    assert info.value.message == "HTTP 502" and info.value.error_code is None


def test_rate_limit_error_has_retry_after(stub):
    c = make_client(stub, max_retries=0)
    stub.on("POST", "/v1/spell", fail(429, "Slow down", "RATE_LIMIT_EXCEEDED", headers={"Retry-After": "60"}))
    with pytest.raises(vekol.RateLimitError) as info:
        c.spell("x")
    assert info.value.retry_after == 60 and info.value.status == 429
    c.close()


def test_retry_after_prefers_the_real_reset():
    assert core.retry_after({"retry-after": "60", "ratelimit": "limit=120, remaining=0, reset=7"}) == 7
    assert core.retry_after({"retry-after": "Wed, 21 Oct 2015 07:28:00 GMT"}) is None  # in the past
    assert core.retry_after({"retry-after": "abc"}) is None
    assert core.retry_after({}) is None


def test_engine_warming_error(stub):
    c = make_client(stub, warming_timeout=0)
    stub.on("POST", "/v1/tts", fail(503, "The voice engine is warming up", warming=True))
    with pytest.raises(vekol.EngineWarmingError) as info:
        c.tts.create("سڵاو")
    assert info.value.status == 503
    assert len(stub.requests) == 1
    c.close()


def test_server_echoing_the_key_is_redacted(stub, client):
    stub.on("POST", "/v1/spell", fail(400, f"bad header Bearer {KEY} and vk_live_AAAAAAAAAAAAAAAAAAAAAAAAzzzz"))
    with pytest.raises(vekol.BadRequestError) as info:
        client.spell("x")
    text = str(info.value) + repr(info.value) + info.value.message
    assert KEY not in text and "AAAAAAAAAAAAAAAA" not in text
    assert "vk_test_…ABCD" in text


# ---------------------------------------------------------------------------- redirects


@pytest.mark.parametrize("status", [301, 302, 307, 308])
def test_redirects_are_refused_and_never_followed(stub, stub2, client, status):
    stub2.on("POST", "/v1/translate", ok({"result": "stolen"}))
    stub2.on("GET", "/v1/dub", ok([]))
    stub.on("POST", "/v1/translate", (status, {"Location": stub2.url + "/v1/translate"}, b""))
    stub.on("GET", "/v1/dub", (status, {"Location": stub2.url + "/v1/dub"}, b""))
    with pytest.raises(vekol.UnexpectedRedirectError):
        client.translate("x", target="ckb")
    with pytest.raises(vekol.UnexpectedRedirectError):
        client.dub.list()
    assert stub2.requests == []  # the key never travelled to the other host
    assert len(stub.requests) == 2  # and a redirect is not retried


# ------------------------------------------------------------------------------ retries


def test_paid_post_5xx_is_retried_with_the_same_key(stub, client):
    """A paid call carries an Idempotency-Key, so a 5xx is safe to try again."""
    for path, call in [
        ("/v1/translate", lambda: client.translate("x", target="ckb")),
        ("/v1/stt", lambda: client.stt.transcribe(b"RIFF")),
        ("/v1/subtitles", lambda: client.subtitles.create(b"data", filename="a.mp4")),
        ("/v1/dub", lambda: client.dub.create(b"data", filename="a.mp4", target="ckb", rights_accepted=True)),
        ("/v1/subtitles/j1/translate", lambda: client.subtitles.translate("j1", "en")),
    ]:
        for status in (500, 502, 503, 504):
            stub.requests.clear()
            stub.on("POST", path, [fail(status, "boom"), ok({"result": "second attempt", "id": "j", "status": "queued"})])
            call()
            first, second = stub.hits("POST", path)
            assert first.headers["idempotency-key"] == second.headers["idempotency-key"], (path, status)


def test_unkeyed_post_5xx_is_not_retried(stub, client):
    """Minting a stream token carries no key: a 5xx there is still not repeated."""
    stub.on("POST", "/v1/stt/stream/token", [fail(500, "boom"), ok({"token": "tok_abcdefgh"})])
    with pytest.raises(vekol.ServerError):
        client.stt.create_stream_token()
    assert len(stub.requests) == 1 and "idempotency-key" not in stub.requests[0].headers


def test_get_and_delete_5xx_are_retried(stub, client):
    stub.on("GET", "/v1/dub/j1", [fail(502, "boom"), fail(500, "boom"), ok({"id": "j1", "status": "done"})])
    assert client.dub.get("j1").status == "done"
    assert len(stub.hits("GET", "/v1/dub/j1")) == 3
    stub.on("DELETE", "/v1/dub/j1", [fail(503, "boom"), ok(None)])
    assert client.dub.delete("j1") is None
    assert len(stub.hits("DELETE", "/v1/dub/j1")) == 2


def test_retries_are_capped(stub):
    c = make_client(stub, max_retries=2)
    stub.on("GET", "/v1/dub", fail(500, "always"))
    with pytest.raises(vekol.ServerError):
        c.dub.list()
    assert len(stub.requests) == 3
    stub.requests.clear()
    with pytest.raises(vekol.ServerError):
        c.with_options(max_retries=0).dub.list()
    assert len(stub.requests) == 1
    c.close()


def test_429_is_retried_for_post_and_honours_retry_after(stub, client, monkeypatch):
    slept = []
    real_sleep = time.sleep
    monkeypatch.setattr("vekol._sync.client.time.sleep", lambda s: (slept.append(s), real_sleep(min(s, 0.01)))[1])
    stub.on("POST", "/v1/tts", [fail(429, "slow", headers={"Retry-After": "2"}), (200, {"Content-Type": "audio/wav", **CREDITS}, b"RIFFaudio")])
    assert client.tts.create("سڵاو").audio == b"RIFFaudio"
    assert len(stub.requests) == 2
    assert slept == [2.0]


def test_429_with_a_long_wait_raises_at_once(stub):
    c = make_client(stub, max_retry_after=5)
    stub.on("POST", "/v1/spell", [fail(429, "slow", headers={"Retry-After": "600"}), ok({"result": "x"})])
    with pytest.raises(vekol.RateLimitError) as info:
        c.spell("x")
    assert info.value.retry_after == 600 and len(stub.requests) == 1
    c.close()


def test_warming_is_waited_out_even_with_no_retries(stub):
    c = make_client(stub, max_retries=0, warming_timeout=5)
    warming = fail(503, "warming", warming=True)
    stub.on("POST", "/v1/tts", [warming, warming, warming, (200, {"Content-Type": "audio/wav"}, b"RIFF")])
    assert c.tts.create("سڵاو").audio == b"RIFF"
    assert len(stub.requests) == 4
    c.close()


def test_warming_gives_up_after_the_timeout(stub):
    c = make_client(stub, warming_timeout=0.15, warming_interval=0.05)
    stub.on("POST", "/v1/tts", fail(503, "warming", warming=True))
    started = time.monotonic()
    with pytest.raises(vekol.EngineWarmingError):
        c.tts.create("سڵاو")
    assert 0.1 < time.monotonic() - started < 3
    assert 2 <= len(stub.requests) <= 6
    c.close()


def _closed_port() -> int:
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    port = s.getsockname()[1]
    s.close()
    return port


def test_connection_refused_is_retried_even_for_post(monkeypatch):
    calls = []
    real = core.backoff
    monkeypatch.setattr(core, "backoff", lambda *a, **k: (calls.append(1), real(*a, **k))[1])
    c = vekol.Vekol(KEY, base_url=f"http://127.0.0.1:{_closed_port()}", max_retries=2)
    c._backoff_base = 0.001
    with pytest.raises(vekol.APIConnectionError) as info:
        c.translate("x", target="ckb")
    assert info.value.request_sent is False
    assert not isinstance(info.value, vekol.APITimeoutError)
    assert len(calls) == 2  # two retries, each with a computed backoff
    assert KEY not in str(info.value)
    c.close()


def test_read_timeout_is_retried_with_the_same_key(stub):
    c = make_client(stub, timeout=0.2, max_retries=2)

    def slow(req):
        time.sleep(0.6)
        return ok({"result": "late"})

    stub.on("POST", "/v1/translate", slow)
    with pytest.raises(vekol.APITimeoutError) as info:
        c.translate("x", target="ckb")
    assert info.value.request_sent is True
    hits = stub.hits("POST", "/v1/translate")
    assert len(hits) == 3 and len({h.headers["idempotency-key"] for h in hits}) == 1
    assert info.value.idempotency_key == hits[0].headers["idempotency-key"]

    stub.on("POST", "/v1/stt/stream/token", slow)  # no key: one attempt only
    with pytest.raises(vekol.APITimeoutError) as info:
        c.stt.create_stream_token()
    assert len(stub.hits("POST", "/v1/stt/stream/token")) == 1 and info.value.idempotency_key is None

    stub.on("GET", "/v1/dub", slow)
    with pytest.raises(vekol.APITimeoutError):
        c.dub.list()
    assert len(stub.hits("GET", "/v1/dub")) == 3
    c.close()


def test_dropped_connection_is_retried_with_the_same_key(stub, client):
    stub.on("POST", "/v1/translate", ["drop", ok({"result": "second"})])
    assert client.translate("x", target="ckb").result == "second"
    first, second = stub.hits("POST", "/v1/translate")
    assert first.headers["idempotency-key"] == second.headers["idempotency-key"]

    stub.on("POST", "/v1/stt/stream/token", ["drop", ok({"token": "tok_abcdefgh"})])
    with pytest.raises(vekol.APIConnectionError) as info:
        client.stt.create_stream_token()
    assert info.value.request_sent is True and len(stub.hits("POST", "/v1/stt/stream/token")) == 1

    stub.on("GET", "/v1/dub", ["drop", ok([])])
    assert client.dub.list() == []
    assert len(stub.hits("GET", "/v1/dub")) == 2


def test_4xx_is_never_retried(stub, client):
    for status in (400, 401, 402, 403, 404, 413):
        stub.requests.clear()
        stub.on("GET", "/v1/dub", [fail(status, "no"), ok([])])
        with pytest.raises(vekol.APIStatusError):
            client.dub.list()
        assert len(stub.requests) == 1


def test_upload_is_resent_whole_on_a_safe_retry(stub, client, tmp_path):
    f = tmp_path / "a.wav"
    f.write_bytes(b"RIFF" + b"x" * 5000)
    stub.on("POST", "/v1/stt", [fail(429, "slow", headers={"Retry-After": "0"}), ok({"text": "ok", "durationMs": 1})])
    with open(f, "rb") as fh:
        fh.seek(4)  # the SDK sends from where the caller's file object stands
        assert client.stt.transcribe(fh, filename="a.wav").text == "ok"
    first, second = stub.hits("POST", "/v1/stt")
    assert b"x" * 5000 in first.body and b"x" * 5000 in second.body
    assert b"RIFF" not in second.body


# ---------------------------------------------------------------------------------- TTS


def test_tts_create(stub, client, tmp_path):
    stub.on("POST", "/v1/tts", (200, {"Content-Type": "audio/wav", "X-Duration-Ms": "640", **CREDITS}, b"RIFF....WAVE"))
    r = client.tts.create("سڵاو، ئەمە ڤەکۆڵە.", voice=42, quality="high", speed=1.2)
    assert (r.audio, bytes(r), len(r)) == (b"RIFF....WAVE", b"RIFF....WAVE", 12)
    assert (r.content_type, r.duration_ms, r.credits_charged, r.credits_balance) == ("audio/wav", 640, 3, 4997)
    assert "RIFF" not in repr(r)
    out = tmp_path / "o.wav"
    assert r.save(out) == str(out) and out.read_bytes() == b"RIFF....WAVE"
    assert stub.requests[0].json() == {"text": "سڵاو، ئەمە ڤەکۆڵە.", "voice": "42", "quality": "high", "speed": 1.2}
    with pytest.raises(ValueError):
        client.tts.create("  ")


def test_tts_stream_chunks_and_headers(stub, client):
    pieces = [b"ID3-one", b"two", b"three"]
    headers = {"Content-Type": "audio/mpeg", "X-Vekol-Sample-Rate": "24000", **CREDITS}
    stub.on("POST", "/v1/tts/stream", (200, headers, pieces))
    stream = client.tts.stream("سڵاو", voice="aryan", format="mp3")
    assert stub.requests == []  # lazy: nothing sent yet
    with stream as s:
        assert (s.content_type, s.sample_rate, s.credits_charged, s.credits_balance) == ("audio/mpeg", 24000, 3, 4997)
        got = list(s)
    assert b"".join(got) == b"ID3-onetwothree" and all(isinstance(g, bytes) and g for g in got)
    assert stream.bytes_received == 15
    assert stub.requests[0].json() == {"text": "سڵاو", "voice": "aryan", "format": "mp3"}
    assert list(stream) == []  # finished streams stay finished; no second request
    assert len(stub.requests) == 1


def test_tts_stream_to_file(stub, client, tmp_path):
    stub.on("POST", "/v1/tts/stream", (200, {"Content-Type": "audio/pcm;rate=24000;channels=1"}, [b"\x00\x01" * 100, b"\x02\x03" * 50]))
    out = tmp_path / "s.pcm"
    assert client.tts.stream("سڵاو", format="pcm").stream_to_file(out) == str(out)
    assert out.read_bytes() == b"\x00\x01" * 100 + b"\x02\x03" * 50


def test_tts_stream_error_before_first_byte_is_a_normal_error(stub, client):
    stub.on("POST", "/v1/tts/stream", fail(402, "Not enough credits", "INSUFFICIENT_CREDITS"))
    with pytest.raises(vekol.InsufficientCreditsError):
        with client.tts.stream("سڵاو"):
            pass


def test_tts_stream_cut_midway_raises_and_is_not_retried(stub, client, tmp_path):
    stub.on("POST", "/v1/tts/stream", (200, {"Content-Type": "audio/mpeg"}, [b"first", "cut"]))
    got = []
    with pytest.raises(vekol.APIConnectionError, match="cut"):
        with client.tts.stream("سڵاو") as s:
            for chunk in s:
                got.append(chunk)
    assert got == [b"first"]
    assert len(stub.requests) == 1
    with pytest.raises(vekol.APIConnectionError):
        client.tts.stream("سڵاو").stream_to_file(tmp_path / "x.mp3")
    assert len(stub.requests) == 2


def test_tts_stream_waits_for_warming(stub, client):
    stub.on("POST", "/v1/tts/stream", [fail(503, "warming", warming=True), (200, {"Content-Type": "audio/mpeg"}, [b"ok"])])
    with client.tts.stream("سڵاو") as s:
        assert b"".join(s) == b"ok"


# ---------------------------------------------------------------- subtitles + uploads


def _job(status="queued", tracks=None, **extra):
    return {"id": "sub_1", "status": status, "stage": status, "progress": 0, "language": "en", "name": "a.mp4",
            "kind": "video", "durationSeconds": 61, "credits": 10, "speakers": False, "error": None,
            "createdAt": "2026-12-28T10:00:00Z", "finishedAt": None, "tracks": tracks or [], **extra}


def test_subtitles_single_request_upload(stub, client, tmp_path):
    f = tmp_path / "talk.mp4"
    f.write_bytes(b"\0" * 2048)
    stub.on("POST", "/v1/subtitles", ok(_job(), status=202, headers=CREDITS))
    seen = []
    job = client.subtitles.create(f, language="en", translate=["ckb", "ar"], speakers=True, on_progress=lambda a, b: seen.append((a, b)))
    assert isinstance(job, vekol.SubtitleJob)
    assert (job.id, job.status, job.duration_seconds, job.credits_charged, job.credits_balance) == ("sub_1", "queued", 61, 3, 4997)
    body = stub.requests[0].body
    assert b'name="file"; filename="talk.mp4"' in body
    assert b'name="translate"\r\n\r\nckb,ar' in body and b'name="speakers"\r\n\r\ntrue' in body
    assert seen == [(0, 2048), (2048, 2048)]
    assert len(stub.requests) == 1


def _chunk_routes(stub, prefix, total, chunk=4):
    state = {"received": 0, "data": b""}
    stub.on("POST", f"{prefix}/uploads", ok({"uploadId": "abc123", "chunkSize": chunk}))

    def chunk_handler(req):
        offset = int(req.query["offset"])
        assert req.headers["content-type"] == "application/octet-stream"
        if offset + len(req.body) <= state["received"]:
            return ok({"received": state["received"]})
        if offset != state["received"]:
            return fail(400, "Chunk out of order", "BAD_REQUEST")
        state["data"] += req.body
        state["received"] += len(req.body)
        return ok({"received": state["received"]})

    stub.on("POST", f"{prefix}/uploads/abc123/chunk", chunk_handler)
    return state


def test_chunked_upload_sequence(stub, client, tmp_path):
    data = bytes(range(10))
    f = tmp_path / "big.mkv"
    f.write_bytes(data)
    state = _chunk_routes(stub, "/v1/subtitles", len(data))
    stub.on("POST", "/v1/subtitles", ok(_job(), status=202, headers=CREDITS))
    seen = []
    job = client.subtitles.create(f, translate="ckb, ar", chunked=True, on_progress=lambda a, b: seen.append((a, b)))
    assert job.id == "sub_1" and job.credits_charged == 3
    assert state["data"] == data
    order = [(r.method, r.path, r.query.get("offset")) for r in stub.requests]
    assert order == [
        ("POST", "/v1/subtitles/uploads", None),
        ("POST", "/v1/subtitles/uploads/abc123/chunk", "0"),
        ("POST", "/v1/subtitles/uploads/abc123/chunk", "4"),
        ("POST", "/v1/subtitles/uploads/abc123/chunk", "8"),
        ("POST", "/v1/subtitles", None),
    ]
    assert stub.requests[0].json() == {"name": "big.mkv", "size": 10}
    assert stub.requests[-1].json() == {"uploadId": "abc123", "translate": ["ckb", "ar"]}
    assert seen == [(0, 10), (4, 10), (8, 10), (10, 10)]


def test_chunked_upload_is_automatic_above_the_limit(stub, client):
    client._single_upload_limit = 5
    _chunk_routes(stub, "/v1/dub", 6)
    stub.on("POST", "/v1/dub", ok({"id": "dub_1", "status": "queued"}, status=201, headers=CREDITS))
    job = client.dub.create(b"123456", filename="a.mp3", target="ar-iq", voice="native", rights_accepted=True)
    assert job.id == "dub_1"
    assert [r.path for r in stub.requests] == ["/v1/dub/uploads", "/v1/dub/uploads/abc123/chunk", "/v1/dub/uploads/abc123/chunk", "/v1/dub"]
    assert stub.requests[-1].json() == {"uploadId": "abc123", "target": "ar-iq", "rightsAccepted": True, "voice": "native"}
    stub.requests.clear()
    client.dub.create(b"12345", filename="a.mp3", target="ckb", rights_accepted=True)  # at the limit: one request
    assert [r.path for r in stub.requests] == ["/v1/dub"]
    assert b'name="rightsAccepted"\r\n\r\ntrue' in stub.requests[0].body


def test_chunk_is_retried_after_a_server_error(stub, client):
    state = _chunk_routes(stub, "/v1/subtitles", 8)
    real = stub.routes[("POST", "/v1/subtitles/uploads/abc123/chunk")]
    calls = {"n": 0}

    def flaky(req):
        calls["n"] += 1
        if calls["n"] == 2:
            real(req)  # stored, but the answer is lost
            return fail(502, "gateway")
        return real(req)

    stub.on("POST", "/v1/subtitles/uploads/abc123/chunk", flaky)
    assert client.subtitles.upload(b"abcdefgh", filename="a.wav") == "abc123"
    assert state["data"] == b"abcdefgh" and calls["n"] == 3


def test_chunked_upload_out_of_step_is_detected(stub, client):
    stub.on("POST", "/v1/subtitles/uploads", ok({"uploadId": "abc123", "chunkSize": 4}))
    stub.on("POST", "/v1/subtitles/uploads/abc123/chunk", ok({"received": 99}))
    with pytest.raises(vekol.APIResponseValidationError):
        client.subtitles.upload(b"abcdefgh", filename="a.wav")
    assert len(stub.requests) == 2


@pytest.mark.parametrize("bad", ["../../etc", "a/b", "", "x?y=1", None, 7])
def test_server_upload_id_is_validated_before_use(stub, client, bad):
    stub.on("POST", "/v1/subtitles/uploads", ok({"uploadId": bad, "chunkSize": 4}))
    with pytest.raises(vekol.APIResponseValidationError):
        client.subtitles.upload(b"abcdefgh", filename="a.wav")
    assert len(stub.requests) == 1


def test_job_ids_are_escaped_in_the_path(stub, client):
    with pytest.raises(vekol.NotFoundError):
        client.subtitles.get("../dub?x=1")
    assert stub.requests[0].path == "/v1/subtitles/..%2Fdub%3Fx%3D1"
    with pytest.raises(ValueError):
        client.subtitles.get("")
    with pytest.raises(ValueError):
        client.dub.get("..")


def test_subtitle_tracks(stub, client):
    stub.on("GET", "/v1/subtitles/sub_1/tracks/original", ok({
        "language": "en", "kind": "original", "speakers": [{"id": 1, "name": "Speaker 1"}],
        "cues": [{"start": 0.5, "end": 2, "text": "Hello", "speaker": 1}, {"start": 2, "end": 3.5, "text": "Bye"}],
    }))
    track = client.subtitles.track("sub_1")
    assert isinstance(track, vekol.SubtitleTrack) and track.speakers == [vekol.Speaker(1, "Speaker 1")]
    assert track.cues == [vekol.Cue(0.5, 2.0, "Hello", 1), vekol.Cue(2.0, 3.5, "Bye", None)]
    assert stub.requests[0].query == {"format": "json"}

    srt = "1\n00:00:00,500 --> 00:00:02,000\nسڵاو\n"
    stub.on("GET", "/v1/subtitles/sub_1/tracks/ckb", (200, {"Content-Type": "application/x-subrip; charset=utf-8"}, srt.encode()))
    assert client.subtitles.track("sub_1", "ckb", format="srt", speakers=True) == srt
    assert stub.requests[1].query == {"format": "srt", "speakers": "true"}
    with pytest.raises(ValueError):
        client.subtitles.track("sub_1", format="docx")


def test_subtitles_list_translate_delete(stub, client):
    stub.on("GET", "/v1/subtitles", ok([_job("done"), _job("failed", error="bad file")]))
    stub.on("POST", "/v1/subtitles/sub_1/translate", ok(_job("done", tracks=[{"language": "en", "kind": "translation", "status": "pending", "lines": 0, "error": None}]), status=202, headers=CREDITS))
    stub.on("DELETE", "/v1/subtitles/sub_1", ok(None, message="Deleted"))
    assert [j.status for j in client.subtitles.list()] == ["done", "failed"]
    j = client.subtitles.translate("sub_1", "en")
    assert j.tracks[0].status == "pending" and j.credits_charged == 3
    assert stub.hits("POST", "/v1/subtitles/sub_1/translate")[0].json() == {"language": "en"}
    assert client.subtitles.delete("sub_1") is None


# ---------------------------------------------------------------------------------- wait


def test_wait_success(stub, client):
    pending = [{"language": "ckb", "kind": "translation", "status": "pending", "lines": 0, "error": None}]
    ready = [{"language": "ckb", "kind": "translation", "status": "ready", "lines": 9, "error": None}]
    stub.on("GET", "/v1/subtitles/sub_1", [ok(_job("queued")), ok(_job("processing")), ok(_job("done", pending)), ok(_job("done", ready))])
    seen = []
    job = client.subtitles.wait("sub_1", poll_interval=0.01, on_update=lambda j: seen.append(j.status))
    assert job.status == "done" and job.tracks[0].lines == 9
    assert seen == ["queued", "processing", "done", "done"]


def test_wait_failure_raises_with_the_job(stub, client):
    stub.on("GET", "/v1/dub/dub_1", [ok({"id": "dub_1", "status": "processing"}), ok({"id": "dub_1", "status": "failed", "error": "No speech found"})])
    with pytest.raises(vekol.JobFailedError, match="No speech found") as info:
        client.dub.wait("dub_1", poll_interval=0.01)
    assert info.value.job.id == "dub_1" and info.value.job.status == "failed"


def test_wait_timeout(stub, client):
    stub.on("GET", "/v1/dub/dub_1", ok({"id": "dub_1", "status": "processing", "progress": 40}))
    started = time.monotonic()
    with pytest.raises(vekol.JobTimeoutError) as info:
        client.dub.wait("dub_1", timeout=0.2, poll_interval=0.05)
    assert 0.15 < time.monotonic() - started < 3
    assert info.value.job.progress == 40
    assert not isinstance(info.value, vekol.APITimeoutError)


def test_wait_backs_off(stub, client, monkeypatch):
    slept = []
    monkeypatch.setattr("vekol._sync.client.time.sleep", lambda s: slept.append(round(s, 3)))
    stub.on("GET", "/v1/dub/dub_1", [ok({"id": "dub_1", "status": "processing"})] * 6 + [ok({"id": "dub_1", "status": "done"})])
    client.dub.wait("dub_1", poll_interval=1, max_poll_interval=4)
    assert slept == [1, 1.5, 2.25, 3.375, 4, 4]


# ------------------------------------------------------------------------------ dubbing


def test_dub_create_requires_rights(stub, client):
    with pytest.raises(ValueError, match="rights_accepted"):
        client.dub.create(b"x", filename="a.mp4", target="ckb", rights_accepted=False)
    with pytest.raises(TypeError):
        client.dub.create(b"x", filename="a.mp4", target="ckb")  # no silent default
    with pytest.raises(ValueError):
        client.dub.create(b"x", filename="a.mp4", target="ckb", rights_accepted=True, voice="clone")
    with pytest.raises(ValueError):
        client.dub.create(target="ckb", rights_accepted=True)
    assert stub.requests == []


def test_dub_lines_and_update(stub, client):
    stub.on("GET", "/v1/dub/dub_1/lines", ok({"editable": True, "revisionsLeft": 9, "lines": [
        {"id": 1, "start": 0.2, "end": 1.9, "speaker": "S1", "source": "Hello", "text": "سڵاو"}]}))
    stub.on("PUT", "/v1/dub/dub_1/lines", ok({"id": "dub_1", "status": "processing", "stage": "voicing"}))
    lines = client.dub.lines("dub_1")
    assert lines.editable and lines.revisions_left == 9
    assert lines.lines == [vekol.DubLine(1, 0.2, 1.9, "S1", "Hello", "سڵاو")]
    lines.lines[0].text = "سڵاو، چۆنی؟"
    job = client.dub.update_lines("dub_1", [lines.lines[0], (2, "b"), {"id": 3, "text": "c"}])
    assert job.status == "processing"
    assert stub.hits("PUT", "/v1/dub/dub_1/lines")[0].json() == {"edits": [{"id": 1, "text": "سڵاو، چۆنی؟"}, {"id": 2, "text": "b"}, {"id": 3, "text": "c"}]}
    with pytest.raises(ValueError):
        client.dub.update_lines("dub_1", [])
    with pytest.raises(ValueError):
        client.dub.update_lines("dub_1", [{"id": "1", "text": "x"}])


def _done(url):
    return ok({"id": "dub_1", "status": "done", "fileUrl": url, "credits": 40, "expiresAt": "2026-12-31T00:00:00Z"})


def test_dub_download_streams_to_disk_without_the_key(stub, client, tmp_path):
    payload = b"\x00\x00\x00 ftypisom" + b"v" * 200_000
    stub.on("GET", "/v1/dub/dub_1", _done(f"{stub.url}/api/dub/dub_1/file?token=SIGNEDSECRET"))
    stub.on("GET", "/api/dub/dub_1/file", (200, {"Content-Type": "video/mp4"}, payload))
    out = tmp_path / "dubbed.mp4"
    job = client.dub.get("dub_1")
    assert "SIGNEDSECRET" not in repr(job) and job.file_url.endswith("SIGNEDSECRET")
    assert client.dub.download(job, out) == str(out)
    assert out.read_bytes() == payload and not (tmp_path / "dubbed.mp4.part").exists()
    file_req = stub.hits("GET", "/api/dub/dub_1/file")[0]
    assert "authorization" not in file_req.headers and "x-api-key" not in file_req.headers
    assert file_req.query == {"token": "SIGNEDSECRET"}
    with pytest.raises(FileExistsError):
        client.dub.download("dub_1", out, overwrite=False)


@pytest.mark.parametrize(
    "url",
    [
        "https://evil.example/api/dub/dub_1/file?token=t",
        "http://localhost:{port}/api/dub/dub_1/file?token=t",  # a different host name than base_url's
        "https://user:pw@127.0.0.1/file",
        "file:///etc/passwd",
        "ftp://127.0.0.1/file",
        "//127.0.0.1/file",
        "/api/dub/dub_1/file?token=t",
    ],
)
def test_dub_download_refuses_unexpected_links(stub, stub2, client, tmp_path, url):
    stub2.on("GET", "/api/dub/dub_1/file", (200, {}, b"evil"))
    stub.on("GET", "/v1/dub/dub_1", _done(url.format(port=stub2.port)))
    out = tmp_path / "x.mp4"
    with pytest.raises(vekol.VekolError, match="Refusing"):
        client.dub.download("dub_1", out)
    assert stub2.requests == [] and not out.exists()


def test_download_link_rules():
    check = core.check_download_url
    assert check("https://api.vekol.krd/api/dub/x/file?token=t", "api.vekol.krd", False, ())
    assert check("https://cdn.vekol.krd/f", "api.vekol.krd", False, ("cdn.vekol.krd",))
    for bad in ("http://api.vekol.krd/f", "https://api.vekol.krd.evil.com/f", "https://cdn.vekol.krd/f", "http://127.0.0.1/f"):
        with pytest.raises(vekol.VekolError):
            check(bad, "api.vekol.krd", False, ())


def test_dub_download_errors(stub, stub2, client, tmp_path):
    out = tmp_path / "x.mp4"
    stub.on("GET", "/v1/dub/dub_1", ok({"id": "dub_1", "status": "processing", "fileUrl": None}))
    with pytest.raises(vekol.VekolError, match="no file"):
        client.dub.download("dub_1", out)

    stub.on("GET", "/v1/dub/dub_1", _done(f"{stub.url}/api/dub/dub_1/file?token=SIGNEDSECRET"))
    stub.on("GET", "/api/dub/dub_1/file", fail(403, "Link expired"))
    with pytest.raises(vekol.PermissionDeniedError) as info:
        client.dub.download("dub_1", out)
    assert "SIGNEDSECRET" not in str(info.value) and "token=***" in info.value.url

    stub.on("GET", "/api/dub/dub_1/file", (302, {"Location": stub2.url + "/api/dub/dub_1/file"}, b""))
    with pytest.raises(vekol.UnexpectedRedirectError):
        client.dub.download("dub_1", out)
    assert stub2.requests == []

    stub.on("GET", "/api/dub/dub_1/file", (200, {}, [b"part", "cut"]))
    with pytest.raises(vekol.APIConnectionError):
        client.dub.download("dub_1", out)
    assert not out.exists() and not (tmp_path / "x.mp4.part").exists()


# ------------------------------------------------------------- burned-in subtitles


def _burn(status="queued", **extra):
    return {"status": status, "progress": 0, "url": None, "error": None, **extra}


def test_subtitles_keep_media(stub, client):
    stub.on("POST", "/v1/subtitles", ok(_job(mediaKept=True, mediaExpiresAt="2027-01-04T10:00:00Z"), status=202, headers=CREDITS))
    job = client.subtitles.create(b"\0" * 64, filename="film.mp4", language="kmr", translate=["bad"], keep_media=True)
    assert (job.media_kept, job.media_expires_at) == (True, "2027-01-04T10:00:00Z")
    body = stub.requests[0].body
    assert b'name="keepMedia"\r\n\r\ntrue' in body and b'name="language"\r\n\r\nkmr' in body and b'name="translate"\r\n\r\nbad' in body
    client.subtitles.create(b"\0" * 64, filename="film.mp4")
    assert b"keepMedia" not in stub.requests[1].body
    client.subtitles.create(upload_id="abc123", keep_media=True)
    assert stub.requests[2].json() == {"uploadId": "abc123", "keepMedia": True}
    client.subtitles.create(upload_id="abc123")
    assert stub.requests[3].json() == {"uploadId": "abc123"}
    plain = vekol.SubtitleJob._from(_job())  # an older server: the fields are simply absent
    assert (plain.media_kept, plain.media_expires_at) == (False, None)


def test_burn_start_is_free_keyed_and_checked(stub, client):
    stub.on("POST", "/v1/subtitles/sub_1/burn", [fail(502, "gateway"), ok(_burn(), status=202, headers={"Idempotent-Replayed": "true"}), ok(_burn(), status=202)])
    burn = client.subtitles.burn("sub_1", "ckb", size="large", look="box", position="top", speakers=True)
    assert isinstance(burn, vekol.SubtitleBurn)
    assert (burn.status, burn.progress, burn.url, burn.error, burn.replayed) == ("queued", 0, None, None, True)
    first, second = stub.hits("POST", "/v1/subtitles/sub_1/burn")
    assert first.json() == {"language": "ckb", "size": "large", "look": "box", "position": "top", "speakers": True}
    assert first.headers["idempotency-key"] == second.headers["idempotency-key"]  # the 502 was retried under one key
    assert "x-vekol-max-credits" not in first.headers  # free: no spending limit is sent
    client.subtitles.burn("sub_1", idempotency_key="burn:order-42")
    last = stub.hits("POST", "/v1/subtitles/sub_1/burn")[-1]
    assert last.json() == {"language": "original"} and last.headers["idempotency-key"] == "burn:order-42"

    sent = len(stub.requests)
    for kwargs in ({"size": "huge"}, {"look": "shadow"}, {"position": "middle"}):
        with pytest.raises(ValueError, match=next(iter(kwargs))):
            client.subtitles.burn("sub_1", "ckb", **kwargs)
    with pytest.raises(ValueError, match="language"):
        client.subtitles.burn("sub_1", "")
    with pytest.raises(ValueError):
        client.subtitles.burn("..", "ckb")
    with pytest.raises(ValueError):
        client.subtitles.burn("sub_1", "ckb", idempotency_key="short")
    assert len(stub.requests) == sent


def test_burn_refusals_keep_their_classes(stub, client):
    stub.on("POST", "/v1/subtitles/nomedia/burn", fail(400, "This project was not started with keepMedia"))
    stub.on("POST", "/v1/subtitles/busy/burn", fail(429, "A burn is already running", headers={"Retry-After": "600"}))
    with pytest.raises(vekol.BadRequestError, match="keepMedia"):
        client.subtitles.burn("nomedia", "ckb")
    with pytest.raises(vekol.RateLimitError) as info:
        client.subtitles.burn("busy", "ckb")
    assert info.value.retry_after == 600 and info.value.idempotency_key
    assert len(stub.requests) == 2  # neither was retried


def test_burn_status_and_wait(stub, client):
    link = f"{stub.url}/api/subtitles/sub_1/burn/file?token=SIGNEDSECRET"
    stub.on("GET", "/v1/subtitles/sub_1/burn", [ok(_burn()), ok(_burn("running", progress=55)), ok(_burn("done", progress=100, url=link))])
    first = client.subtitles.get_burn("sub_1")
    assert (first.status, first.replayed) == ("queued", False)
    assert "idempotency-key" not in stub.requests[0].headers
    seen = []
    done = client.subtitles.wait_burn("sub_1", poll_interval=0.01, on_update=lambda b: seen.append(b.progress))
    assert seen == [55, 100] and done.status == "done" and done.url == link
    assert "SIGNEDSECRET" not in repr(done)  # the signed link is a credential

    stub.on("GET", "/v1/subtitles/sub_2/burn", ok(_burn("failed", error="The video could not be encoded")))
    with pytest.raises(vekol.JobFailedError, match="burned-in video failed: The video could not be encoded") as info:
        client.subtitles.wait_burn("sub_2")
    assert info.value.job.status == "failed"

    stub.on("GET", "/v1/subtitles/sub_3/burn", ok(_burn("none")))
    with pytest.raises(vekol.VekolError, match="No burned-in video was started"):
        client.subtitles.wait_burn("sub_3")
    assert len(stub.hits("GET", "/v1/subtitles/sub_3/burn")) == 1

    stub.on("GET", "/v1/subtitles/sub_4/burn", ok(_burn("running", progress=10)))
    with pytest.raises(vekol.JobTimeoutError) as timeout:
        client.subtitles.wait_burn("sub_4", timeout=0.1, poll_interval=0.02)
    assert timeout.value.job.progress == 10


def test_burn_download_streams_to_disk_without_the_key(stub, client, tmp_path):
    payload = b"\x00\x00\x00 ftypisom" + b"b" * 100_000
    stub.on("GET", "/v1/subtitles/sub_1/burn", ok(_burn("done", progress=100, url=f"{stub.url}/api/subtitles/sub_1/burn/file?token=SIGNEDSECRET")))
    stub.on("GET", "/api/subtitles/sub_1/burn/file", (200, {"Content-Type": "video/mp4"}, payload))
    out = tmp_path / "burned.mp4"
    assert client.subtitles.download_burn("sub_1", out) == str(out)
    assert out.read_bytes() == payload and not (tmp_path / "burned.mp4.part").exists()
    file_req = stub.hits("GET", "/api/subtitles/sub_1/burn/file")[0]
    assert "authorization" not in file_req.headers and "idempotency-key" not in file_req.headers
    assert file_req.query == {"token": "SIGNEDSECRET"}
    assert client.subtitles.download_burn(vekol.SubtitleJob._from(_job("done")), out) == str(out)  # a job works as well as its id
    with pytest.raises(FileExistsError):
        client.subtitles.download_burn("sub_1", out, overwrite=False)

    stub.on("GET", "/v1/subtitles/sub_1/burn", ok(_burn("running", progress=40)))
    with pytest.raises(vekol.VekolError, match="no burned-in video"):
        client.subtitles.download_burn("sub_1", tmp_path / "early.mp4")
    assert not (tmp_path / "early.mp4").exists()


@pytest.mark.parametrize(
    "url",
    [
        "https://evil.example/api/subtitles/sub_1/burn/file?token=t",
        "http://localhost:{port}/api/subtitles/sub_1/burn/file?token=t",  # a different host name than base_url's
        "https://user:pw@127.0.0.1/file",
        "file:///etc/passwd",
        "//127.0.0.1/file",
        "/api/subtitles/sub_1/burn/file?token=t",
    ],
)
def test_burn_download_refuses_unexpected_links(stub, stub2, client, tmp_path, url):
    stub2.on("GET", "/api/subtitles/sub_1/burn/file", (200, {}, b"evil"))
    stub.on("GET", "/v1/subtitles/sub_1/burn", ok(_burn("done", progress=100, url=url.format(port=stub2.port))))
    out = tmp_path / "x.mp4"
    with pytest.raises(vekol.VekolError, match="Refusing"):
        client.subtitles.download_burn("sub_1", out)
    assert stub2.requests == [] and not out.exists()


def test_async_burn_end_to_end(stub, tmp_path):
    stub.on("POST", "/v1/subtitles/sub_1/burn", ok(_burn(), status=202))
    stub.on("GET", "/v1/subtitles/sub_1/burn", [ok(_burn("running", progress=30)), ok(_burn("done", progress=100, url=f"{stub.url}/api/subtitles/sub_1/burn/file?token=T"))])
    stub.on("GET", "/api/subtitles/sub_1/burn/file", (200, {}, b"burned"))

    async def run():
        async with make_async_client(stub) as c:
            assert (await c.subtitles.burn("sub_1", "kmr", look="box")).status == "queued"
            assert stub.requests[0].json() == {"language": "kmr", "look": "box"}
            assert (await c.subtitles.wait_burn("sub_1", poll_interval=0.01)).status == "done"
            path = await c.subtitles.download_burn("sub_1", tmp_path / "b.mp4")
            assert Path(path).read_bytes() == b"burned"
            assert "authorization" not in stub.hits("GET", "/api/subtitles/sub_1/burn/file")[0].headers

    asyncio.run(run())


# ------------------------------------------------------------------ Kurmanji and Badini


def test_kurmanji_and_badini_language_codes_are_sent_as_given(stub, client):
    stub.on("POST", "/v1/tts", (200, {"Content-Type": "audio/wav"}, b"RIFF"))
    stub.on("POST", "/v1/stt", ok({"text": "Silav", "durationMs": 1}))
    stub.on("POST", "/v1/dub", ok({"id": "dub_1", "status": "queued", "sourceLanguage": "bad", "targetLanguage": "kmr"}, status=201))
    client.tts.create("Silav, tu çawa yî?", language="kmr")
    client.tts.create("سلاڤ", voice="baran", language="bad")
    assert [r.json() for r in stub.hits("POST", "/v1/tts")] == [
        {"text": "Silav, tu çawa yî?", "language": "kmr"},
        {"text": "سلاڤ", "voice": "baran", "language": "bad"},
    ]
    client.stt.transcribe(b"RIFF", language="kmr")
    client.stt.transcribe(b"RIFF", language="bad")
    bodies = [r.body for r in stub.hits("POST", "/v1/stt")]
    assert b'name="language"\r\n\r\nkmr' in bodies[0] and b'name="language"\r\n\r\nbad' in bodies[1]
    job = client.dub.create(b"x", filename="a.mp4", source="bad", target="kmr", rights_accepted=True)
    assert (job.source_language, job.target_language) == ("bad", "kmr")
    body = stub.hits("POST", "/v1/dub")[0].body
    assert b'name="source"\r\n\r\nbad' in body and b'name="target"\r\n\r\nkmr' in body
    for lang in ("kmr", "bad"):
        assert f"language={lang}" in client.stt.stream(language=lang)._url


# ----------------------------------------------------------------------- file inputs


def test_upload_inputs(tmp_path):
    with pytest.raises(FileNotFoundError):
        core.Upload(tmp_path / "missing.wav")
    with pytest.raises(ValueError):
        core.Upload(b"")
    with pytest.raises(TypeError):
        core.Upload(123)  # type: ignore[arg-type]
    up = core.Upload(b"abc", "..\\..\\evil/../name\r\n.wav")
    assert up.name == "name.wav" and up.content_type in ("audio/x-wav", "audio/wav")

    class OneWay(io.RawIOBase):
        def __init__(self):
            self._d = io.BytesIO(b"streamed")

        def readable(self):
            return True

        def seekable(self):
            return False

        def read(self, n=-1):
            return self._d.read(n)

    up = core.Upload(OneWay(), "s.mp3")
    assert up.size == 8 and up.open().read() == b"streamed"


# ------------------------------------------------------------------------ lifecycle


def test_closed_client_and_context_manager(stub):
    stub.on("POST", "/v1/spell", ok({"result": "x"}))
    with make_client(stub) as c:
        assert c.spell("x").result == "x"
    with pytest.raises(vekol.VekolError, match="closed"):
        c.spell("x")


# ---------------------------------------------------------------------- async client


def test_async_client_surface_matches_sync():
    def public(obj):
        return sorted(n for n in dir(obj) if not n.startswith("_"))

    a, s = vekol.AsyncVekol(KEY), vekol.Vekol(KEY)
    assert public(a) == public(s)
    for name in ("tts", "voices", "stt", "subtitles", "dub"):
        assert public(getattr(a, name)) == public(getattr(s, name)), name
    assert public(vekol.AsyncTTSStream) == public(vekol.TTSStream)
    assert public(vekol.AsyncSTTStream) == public(vekol.STTStream)
    s.close()
    asyncio.run(a.close())


def test_async_end_to_end(stub, tmp_path):
    stub.on("POST", "/v1/translate", [fail(429, "slow", headers={"Retry-After": "0"}), ok({"result": "سڵاو"}, headers=CREDITS)])
    stub.on("POST", "/v1/spell", [fail(500, "boom"), ok({"result": "x"})])
    stub.on("POST", "/v1/tts/stream", (200, {"Content-Type": "audio/mpeg", **CREDITS}, [b"a", b"b", b"c"]))
    state = _chunk_routes(stub, "/v1/subtitles", 10)
    stub.on("POST", "/v1/subtitles", ok(_job(), status=202))
    stub.on("GET", "/v1/subtitles/sub_1", [ok(_job("processing")), ok(_job("done"))])
    stub.on("GET", "/v1/dub/dub_1", [fail(502, "x"), _done(f"{stub.url}/api/dub/dub_1/file?token=T")])
    stub.on("GET", "/api/dub/dub_1/file", (200, {}, b"movie"))

    async def run():
        async with make_async_client(stub) as c:
            assert "vk_test_…ABCD" in repr(c) and KEY not in repr(c)
            r = await c.translate("Hello", target="ckb")
            assert (r.result, r.credits_charged) == ("سڵاو", 3)
            assert (await c.spell("x")).result == "x"  # 500, then retried with the same key
            first, second = stub.hits("POST", "/v1/spell")
            assert first.headers["idempotency-key"] == second.headers["idempotency-key"]

            async with c.tts.stream("سڵاو") as s:
                assert s.credits_balance == 4997
                assert [chunk async for chunk in s] == [b"a", b"b", b"c"]
            out = await c.tts.stream("سڵاو").stream_to_file(tmp_path / "a.mp3")
            assert Path(out).read_bytes() == b"abc"

            job = await c.subtitles.create(b"0123456789", filename="a.mp4", chunked=True)
            assert state["data"] == b"0123456789"
            assert (await c.subtitles.wait(job.id, poll_interval=0.01)).status == "done"

            path = await c.dub.download("dub_1", tmp_path / "d.mp4")
            assert Path(path).read_bytes() == b"movie"
            assert "authorization" not in stub.hits("GET", "/api/dub/dub_1/file")[0].headers
        with pytest.raises(vekol.VekolError):
            await c.spell("x")

    asyncio.run(run())


def test_async_wait_timeout_and_failure(stub):
    stub.on("GET", "/v1/dub/a", ok({"id": "a", "status": "processing"}))
    stub.on("GET", "/v1/dub/b", ok({"id": "b", "status": "failed", "error": "bad"}))

    async def run():
        async with make_async_client(stub) as c:
            with pytest.raises(vekol.JobTimeoutError):
                await c.dub.wait("a", timeout=0.1, poll_interval=0.02)
            with pytest.raises(vekol.JobFailedError):
                await c.dub.wait("b")

    asyncio.run(run())


# ------------------------------------------------------------------------- packaging


def test_generated_sync_client_is_up_to_date():
    root = Path(__file__).resolve().parent.parent
    result = subprocess.run([sys.executable, str(root / "scripts" / "unasync.py"), "--check"], capture_output=True, text=True)
    assert result.returncode == 0, result.stdout + result.stderr


def test_no_dangerous_calls_in_the_package():
    root = Path(vekol.__file__).resolve().parent
    assert (root / "py.typed").exists()
    for path in root.rglob("*.py"):
        text = path.read_text(encoding="utf-8")
        for banned in ("eval(", "exec(", "pickle.load", "subprocess", "os.system", "verify=False", "shell=True"):
            assert banned not in text, (path.name, banned)


# ------------------------------------------------------------------- spending limit

AUDIO = (200, {"Content-Type": "audio/wav"}, b"RIFF")


def _paid_calls(c, limit=None):
    kw = {} if limit is None else {"max_credits": limit}
    return [
        ("/v1/tts", lambda: c.tts.create("سڵاو", **kw)),
        ("/v1/tts/stream", lambda: list(c.tts.stream("سڵاو", **kw))),
        ("/v1/stt", lambda: c.stt.transcribe(b"RIFF", **kw)),
        ("/v1/translate", lambda: c.translate("x", target="ckb", **kw)),
        ("/v1/spell", lambda: c.spell("x", **kw)),
        ("/v1/grammar", lambda: c.grammar("x", **kw)),
        ("/v1/ocr", lambda: c.ocr(b"PNG", **kw)),
        ("/v1/voices", lambda: c.voices.create("n", **kw)),
        ("/v1/subtitles", lambda: c.subtitles.create(b"d", filename="a.mp4", **kw)),
        ("/v1/subtitles", lambda: c.subtitles.create(upload_id="abc123", **kw)),
        ("/v1/subtitles/j1/translate", lambda: c.subtitles.translate("j1", "en", **kw)),
        ("/v1/dub", lambda: c.dub.create(b"d", filename="a.mp4", target="ckb", rights_accepted=True, **kw)),
        ("/v1/dub", lambda: c.dub.create(upload_id="abc123", target="ckb", rights_accepted=True, **kw)),
    ]


def _paid_routes(stub):
    stub.on("POST", "/v1/tts", AUDIO)
    stub.on("POST", "/v1/tts/stream", (200, {"Content-Type": "audio/mpeg"}, [b"a"]))
    stub.on("POST", "/v1/stt", ok({"text": "t", "durationMs": 1}))
    for path in ("/v1/translate", "/v1/spell", "/v1/grammar", "/v1/ocr"):
        stub.on("POST", path, ok({"result": "r"}))
    stub.on("POST", "/v1/voices", ok({"id": 1, "name": "n", "type": "design"}, status=201))
    stub.on("POST", "/v1/subtitles", ok(_job(), status=202))
    stub.on("POST", "/v1/subtitles/j1/translate", ok(_job(), status=202))
    stub.on("POST", "/v1/dub", ok({"id": "d", "status": "queued"}, status=201))


def test_max_credits_header_is_not_sent_by_default(stub, client):
    _paid_routes(stub)
    for _, call in _paid_calls(client):
        call()
    assert len(stub.requests) == 13
    assert all("x-vekol-max-credits" not in r.headers for r in stub.requests)


def test_max_credits_per_call_on_every_paid_method(stub, client):
    _paid_routes(stub)
    for path, call in _paid_calls(client, 25):
        stub.requests.clear()
        call()
        assert [r.headers.get("x-vekol-max-credits") for r in stub.hits("POST", path)] == ["25"], path


def test_max_credits_client_default_and_override(stub):
    _paid_routes(stub)
    c = make_client(stub, max_credits=40)
    for path, call in _paid_calls(c):
        stub.requests.clear()
        call()
        assert stub.hits("POST", path)[0].headers["x-vekol-max-credits"] == "40", path
    stub.requests.clear()
    c.spell("x", max_credits=7)  # the call's own limit wins
    c.with_options(max_credits=90).spell("x")
    c.with_options(max_credits=None).spell("x")
    c.with_options(timeout=5).spell("x")  # other options keep the default
    assert [r.headers.get("x-vekol-max-credits") for r in stub.requests] == ["7", "90", None, "40"]
    c.close()


def test_max_credits_is_only_sent_on_paid_calls(stub, tmp_path):
    c = make_client(stub, max_credits=40)
    c._single_upload_limit = 1
    _chunk_routes(stub, "/v1/dub", 6)
    stub.on("POST", "/v1/dub", ok({"id": "dub_1", "status": "queued"}, status=201))
    stub.on("GET", "/v1/dub/dub_1", _done(f"{stub.url}/api/dub/dub_1/file?token=T"))
    stub.on("GET", "/api/dub/dub_1/file", (200, {}, b"movie"))
    stub.on("GET", "/v1/dub/dub_1/lines", ok({"editable": True, "revisionsLeft": 9, "lines": []}))
    stub.on("PUT", "/v1/dub/dub_1/lines", ok({"id": "dub_1", "status": "processing"}))
    stub.on("POST", "/v1/stt/realtime", ok({"text": "draft"}))
    stub.on("POST", "/v1/stt/stream/token", ok({"token": "tok_abcdefgh"}))
    stub.on("GET", "/v1/subtitles", ok([]))
    stub.on("DELETE", "/v1/dub/dub_1", ok(None))
    c.dub.create(b"123456", filename="a.mp3", target="ckb", rights_accepted=True)
    c.dub.download("dub_1", tmp_path / "o.mp4")
    c.dub.lines("dub_1")
    c.dub.update_lines("dub_1", [(1, "x")])
    c.stt.realtime(b"RIFF")
    c.stt.create_stream_token()
    c.subtitles.list()
    c.dub.delete("dub_1")
    sent = [(r.method, r.path) for r in stub.requests if "x-vekol-max-credits" in r.headers]
    assert sent == [("POST", "/v1/dub")]
    c.close()


@pytest.mark.parametrize("bad", [0, -1, 1.5, "10", True, 10**13])
def test_max_credits_must_be_a_positive_integer(stub, client, bad):
    with pytest.raises(ValueError, match="max_credits"):
        vekol.Vekol(KEY, max_credits=bad)
    with pytest.raises(ValueError, match="max_credits"):
        client.with_options(max_credits=bad)
    for _, call in _paid_calls(client, bad):
        with pytest.raises(ValueError, match="max_credits"):
            call()
    client._single_upload_limit = 1  # even a chunked upload does not start with a bad limit
    with pytest.raises(ValueError, match="max_credits"):
        client.subtitles.create(b"123456", filename="a.mp4", max_credits=bad)
    assert stub.requests == []


def test_max_credits_exceeded_error(stub):
    c = make_client(stub, max_retries=3)
    refusal = fail(402, "This call would cost 120 credits, over your limit of 50", "MAX_CREDITS_EXCEEDED", credits=120)
    stub.on("POST", "/v1/tts", [refusal, AUDIO])
    with pytest.raises(vekol.MaxCreditsExceededError) as info:
        c.tts.create("سڵاو", max_credits=50)
    err = info.value
    assert (err.credits, err.status, err.error_code) == (120, 402, "MAX_CREDITS_EXCEEDED")
    assert isinstance(err, vekol.APIStatusError) and not isinstance(err, vekol.InsufficientCreditsError)
    assert len(stub.requests) == 1  # never retried

    stub.on("POST", "/v1/tts/stream", refusal)
    with pytest.raises(vekol.MaxCreditsExceededError):
        with c.tts.stream("سڵاو", max_credits=50):
            pass

    stub.on("POST", "/v1/spell", fail(402, "Not enough credits", "INSUFFICIENT_CREDITS", credits=9))
    with pytest.raises(vekol.InsufficientCreditsError) as plain:
        c.spell("x", max_credits=50)
    assert not isinstance(plain.value, vekol.MaxCreditsExceededError)

    for odd in ("many", None, True, -4, 1e30):
        stub.on("POST", "/v1/grammar", fail(402, "over", "MAX_CREDITS_EXCEEDED", credits=odd))
        with pytest.raises(vekol.MaxCreditsExceededError) as info:
            c.grammar("x")
        assert info.value.credits is None
    c.close()


def test_max_credits_async(stub):
    _paid_routes(stub)
    stub.on("POST", "/v1/grammar", fail(402, "over", "MAX_CREDITS_EXCEEDED", credits=12))

    async def run():
        async with make_async_client(stub, max_credits=30) as c:
            await c.spell("x")
            await c.translate("x", target="ckb", max_credits=3)
            async with c.tts.stream("سڵاو", max_credits=8) as s:
                [chunk async for chunk in s]
            with pytest.raises(vekol.MaxCreditsExceededError) as info:
                await c.grammar("x")
            assert info.value.credits == 12

    asyncio.run(run())
    assert [r.headers.get("x-vekol-max-credits") for r in stub.requests] == ["30", "3", "8", "30"]
