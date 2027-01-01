# Changelog

## 0.3.0

- **Kurmanji and Badini.** `kmr` and `bad` are documented as `language` for text-to-speech (voices
  `baran`, `serhad`, `renas`, `welat`, `ciwan`, `berfin`, `zelal`; with `language="bad"` they speak
  Badini), speech-to-text (files and live) and as spoken and target languages for subtitles and
  dubbing. Language arguments were already free strings, so nothing changes in behaviour.
- **Burned-in subtitles.** `subtitles.create(..., keep_media=True)` keeps the upload for 72 hours
  (`SubtitleJob.media_kept`, `.media_expires_at`); `subtitles.burn()`, `get_burn()`, `wait_burn()`
  and `download_burn()` make and fetch the MP4 (`SubtitleBurn`). Free.
- **Webhooks.** `vekol.verify_webhook(payload, signature, secret, tolerance=300)` checks the
  `X-Vekol-Signature` of a webhook request (standard library only, no client or key needed) and
  returns a `WebhookEvent`; `WebhookVerificationError` when it does not pass.
- The README states the current prices.

## 0.2.0

- Every paid call is sent with an `Idempotency-Key` (a fresh key per call, the same key for each
  retry), so the server charges it once. Pass your own with `idempotency_key=`.
- New retry rule: timeouts, dropped connections and 5xx answers on paid calls are now retried
  automatically (they used to be raised at once). `409 IDEMPOTENCY_IN_PROGRESS` is waited out for
  up to about 60 s.
- `IdempotencyError` for a key reused with a different request, for an answer that cannot be sent
  again (audio: the request ran and was charged once, its answer was lost), and for a first
  request still running after the wait.
- Results have `replayed` (true when the server answered from a stored result); errors of paid
  calls have `idempotency_key`.
- `dub.update_lines` accepts `idempotency_key=` and is retried like the other paid calls.

## 0.1.2

- Package page: link to Revge; install hint for systems without a `pip` command.

## 0.1.1

- Package page: Vekol logo, author.
- The WebSocket message type is checked rather than assumed (works with every supported `websockets` version).

## 0.1.0 — 2026-12-28

First release.

- `Vekol` (blocking) and `AsyncVekol` clients with the same surface.
- Text-to-speech (`tts.create`, `tts.stream`), custom voices (`voices.create`).
- Speech-to-text: files (`stt.transcribe`), quick drafts (`stt.realtime`), live sessions over
  WebSocket (`stt.stream`, `stt.create_stream_token`; optional extra `vekol[realtime]`).
- `translate`, `spell`, `grammar`, `ocr`.
- Subtitle and dubbing jobs with automatic chunked upload for large files, `wait()` and, for
  dubs, `download()`.
- Spending limit: `max_credits` on the client and on every paid call (`X-Vekol-Max-Credits`);
  a call that would cost more raises `MaxCreditsExceededError` and is not charged.
- Typed results and errors; automatic retries that never repeat a call that may have been charged.
