# Changelog

## 0.1.0

First release.

- Text-to-speech (`tts.create`, `tts.stream`), designed voices (`voices.create`), the built-in voice list.
- Speech-to-text: files (`stt.transcribe`), free previews (`stt.realtime`), live sessions over WebSocket (`stt.stream`, `stt.createStreamToken`).
- `translate`, `spell`, `grammar`, `ocr`.
- Subtitles and dubbing job APIs with automatic chunked upload, `wait()` and downloads.
- Typed errors, a retry rule that never repeats a call that may have been charged, per-call `timeoutMs` and `signal`.
- ESM and CommonJS builds with type declarations; no runtime dependencies.
