# Changelog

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
