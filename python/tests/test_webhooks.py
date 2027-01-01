"""Webhook signatures. Made-up secret and events: nothing here talks to any host."""

from __future__ import annotations

import hashlib
import hmac
import json
import time

import pytest

import vekol
from vekol import verify_webhook

SECRET = "whsec_0123456789abcdefghijklmnopqrstuv"
NOW = 1_800_000_000


def sign(body, t=NOW, secret=SECRET):
    raw = body.encode("utf-8") if isinstance(body, str) else bytes(body)
    return f"t={t},v1=" + hmac.new(secret.encode(), str(t).encode() + b"." + raw, hashlib.sha256).hexdigest()


def event(type_, data=None):
    return json.dumps({"id": "evt_1", "type": type_, "createdAt": "2027-01-15T08:00:00.000Z", "data": data or {}}, ensure_ascii=False)


def test_a_correctly_signed_event_is_returned_from_bytes_or_str():
    body = event("subtitles.completed", {"id": "j1", "status": "done", "name": "فیلم", "mediaKept": True,
                                         "tracks": [{"language": "ckb", "kind": "original", "status": "ready", "lines": 3, "error": None}]})
    header = sign(body)
    ev = verify_webhook(body, header, SECRET, now=NOW)
    assert isinstance(ev, vekol.WebhookEvent)
    assert (ev.id, ev.type, ev.created_at) == ("evt_1", "subtitles.completed", "2027-01-15T08:00:00.000Z")
    assert ev.data["name"] == "فیلم"
    job = ev.subtitle_job
    assert isinstance(job, vekol.SubtitleJob) and (job.id, job.status, job.media_kept, job.tracks[0].lines) == ("j1", "done", True, 3)
    assert ev.dub_job is None and ev.burn is None and ev.translation is None
    raw = body.encode("utf-8")
    for same in (raw, bytearray(raw), memoryview(raw)):
        assert verify_webhook(same, header, SECRET, now=NOW) == ev


def test_every_event_type_and_its_typed_view():
    ev = lambda t, d: verify_webhook(event(t, d), sign(event(t, d)), SECRET, now=NOW)  # noqa: E731
    assert ev("webhook.test", {"message": "It works"}).data == {"message": "It works"}
    assert ev("subtitles.failed", {"id": "j1", "status": "failed", "error": "No speech"}).subtitle_job.error == "No speech"
    done = ev("subtitles.translation.completed", {"id": "j1", "status": "done", "translation": "kmr"})
    assert (done.translation, done.subtitle_job.id) == ("kmr", "j1")
    assert ev("subtitles.translation.failed", {"id": "j1", "translation": "bad"}).translation == "bad"
    link = "https://api.vekol.krd/api/subtitles/j1/burn/file?token=SIGNED"
    burned = ev("subtitles.burn.completed", {"id": "j1", "status": "done", "burn": {"status": "done", "progress": 100, "url": link, "error": None, "language": "ckb"}})
    assert isinstance(burned.burn, vekol.SubtitleBurn)
    assert (burned.burn.status, burned.burn.progress, burned.burn.url, burned.burn.language) == ("done", 100, link, "ckb")
    assert burned.subtitle_job.id == "j1" and "SIGNED" not in repr(burned) and "SIGNED" not in repr(burned.burn)
    failed = ev("subtitles.burn.failed", {"id": "j1", "burn": {"status": "failed", "progress": 40, "url": None, "error": "x", "language": "original"}})
    assert (failed.burn.status, failed.burn.error) == ("failed", "x")
    dub = ev("dub.completed", {"id": "d1", "status": "done", "targetLanguage": "bad", "fileUrl": "https://api.vekol.krd/api/dub/d1/file?token=SIGNED"})
    assert isinstance(dub.dub_job, vekol.DubJob) and (dub.dub_job.id, dub.dub_job.target_language) == ("d1", "bad")
    assert dub.subtitle_job is None and "SIGNED" not in repr(dub)
    assert ev("dub.failed", {"id": "d1", "status": "failed", "error": "x"}).dub_job.status == "failed"
    later = ev("something.new", {"later": True})  # a type this SDK does not know yet still verifies
    assert later.data == {"later": True} and later.subtitle_job is None and later.dub_job is None


def test_wrong_signature_changed_body_wrong_secret_or_changed_stamp_is_refused():
    body = event("dub.completed", {"id": "d1", "status": "done"})
    header = sign(body)
    digest = header.split("v1=")[1]
    for b, h, s in [
        (body.replace("d1", "d2"), header, SECRET),
        (body + " ", header, SECRET),
        (body, header, "whsec_another_secret_0000000000000"),
        (body, sign(body, secret=SECRET[:-1]), SECRET),
        (body, header.replace(f"t={NOW}", f"t={NOW + 1}"), SECRET),  # the time stamp is part of what is signed
        (body, f"t={NOW},v1={'0' * 64}", SECRET),
        (body, f"t={NOW},v1={digest[:62]}", SECRET),  # a shortened signature
        (json.dumps(json.loads(body), indent=2), header, SECRET),  # parsed and printed again: not the same bytes
    ]:
        with pytest.raises(vekol.WebhookVerificationError, match="does not match") as info:
            verify_webhook(b, h, s, now=NOW)
        assert isinstance(info.value, vekol.VekolError) and SECRET not in str(info.value)


def test_the_time_stamp_must_be_inside_the_tolerance():
    body = event("dub.completed", {"id": "d1"})
    with pytest.raises(vekol.WebhookVerificationError, match="outside the tolerance of 300 seconds"):
        verify_webhook(body, sign(body, NOW - 301), SECRET, now=NOW)
    with pytest.raises(vekol.WebhookVerificationError, match="outside the tolerance"):
        verify_webhook(body, sign(body, NOW + 301), SECRET, now=NOW)
    assert verify_webhook(body, sign(body, NOW - 300), SECRET, now=NOW).id == "evt_1"
    assert verify_webhook(body, sign(body, NOW + 299), SECRET, now=NOW).id == "evt_1"
    assert verify_webhook(body, sign(body, NOW - 301), SECRET, now=NOW, tolerance=600).id == "evt_1"
    with pytest.raises(vekol.WebhookVerificationError, match="tolerance of 10 seconds"):
        verify_webhook(body, sign(body, NOW - 11), SECRET, now=NOW, tolerance=10)
    # An old request with a forged signature says "does not match", not how old it is.
    with pytest.raises(vekol.WebhookVerificationError, match="does not match"):
        verify_webhook(body, f"t={NOW - 9999},v1={'ab' * 32}", SECRET, now=NOW)
    # Without now=, the real clock is used.
    fresh = int(time.time())
    assert verify_webhook(body, sign(body, fresh), SECRET).id == "evt_1"
    with pytest.raises(vekol.WebhookVerificationError, match="outside the tolerance"):
        verify_webhook(body, sign(body, fresh - 3600), SECRET)
    for bad in (0, -5, float("nan"), float("inf"), "300", True):
        with pytest.raises(ValueError, match="tolerance"):
            verify_webhook(body, sign(body), SECRET, now=NOW, tolerance=bad)


def test_missing_or_malformed_header():
    body = event("webhook.test")
    good = sign(body)
    t, v1 = good.split(",")
    for header in (None, "", "x" * 2000, 7):
        with pytest.raises(vekol.WebhookVerificationError, match="header is missing"):
            verify_webhook(body, header, SECRET, now=NOW)
    for header in ("nonsense", t, v1, f"{t},v1=zz", f"{t},v1=abc", f"t=soon,{v1}", f"t=-5,{v1}", f"t=1e9,{v1}", f"t=١٢٣,{v1}", f"{t},v0={v1[3:]}", f"{t},v1="):
        with pytest.raises(vekol.WebhookVerificationError, match="malformed"):
            verify_webhook(body, header, SECRET, now=NOW)
    assert verify_webhook(body, f" {t} , {v1} ", SECRET, now=NOW).type == "webhook.test"
    assert verify_webhook(body, f"{v1},{t}", SECRET, now=NOW).type == "webhook.test"
    # Several v1 values (a secret being rotated): one good one is enough.
    assert verify_webhook(body, f"{t},v1={'0' * 64},{v1},v2=later", SECRET, now=NOW).type == "webhook.test"
    assert verify_webhook(body, f"{t},v1={v1[3:].upper()}", SECRET, now=NOW).type == "webhook.test"


def test_a_signed_body_that_is_not_an_event_and_wrong_arguments():
    for body in ("not json", "[]", '"text"', "null", '{"id":"evt_1"}', '{"id":1,"type":"dub.failed","createdAt":"x","data":{}}',
                 '{"id":"e","type":"dub.failed","createdAt":"x","data":null}', b"{\xff}"):
        with pytest.raises(vekol.WebhookVerificationError, match="not JSON|not a Vekol event"):
            verify_webhook(body, sign(body), SECRET, now=NOW)
    body = event("webhook.test")
    for secret in ("", None, 7, b"whsec_bytes"):
        with pytest.raises(ValueError, match="signing secret"):
            verify_webhook(body, sign(body), secret, now=NOW)
    with pytest.raises(TypeError, match="RAW request body"):  # the classic mistake: the body after a JSON parser had it
        verify_webhook(json.loads(body), sign(body), SECRET, now=NOW)
    huge = "x" * (5 * 1024 * 1024 + 1)
    with pytest.raises(vekol.WebhookVerificationError, match="too large"):
        verify_webhook(huge, sign(huge), SECRET, now=NOW)


def test_it_needs_no_client_and_no_key(monkeypatch):
    monkeypatch.delenv("VEKOL_API_KEY", raising=False)
    body = event("dub.failed", {"id": "d1", "status": "failed", "error": "x"})
    assert vekol.verify_webhook(body, sign(body), SECRET, now=NOW).dub_job.error == "x"
    import vekol.webhooks as module

    source = open(module.__file__, encoding="utf-8").read()
    assert "httpx" not in source and "compare_digest" in source  # standard library only, constant-time compare
