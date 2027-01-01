# Changelog

## 0.3.0

- **Kurmanji and Badini.** `kmr` and `bad` are accepted as `language` in text-to-speech,
  `stt.transcribe` and live speech-to-text (`stt.stream`), and documented as spoken and target
  languages for subtitles and dubbing. The built-in voice list has the seven Kurmanji voices
  (`baran`, `serhad`, `renas`, `welat`, `ciwan`, `berfin`, `zelal`), listed again under `bad`:
  with `language: 'bad'` they speak Badini. `BuiltInVoice['language']` is now
  `'ckb' | 'kmr' | 'bad' | 'en' | 'ar'`, and a voice id can appear under two languages.
- **Burned-in subtitles.** `subtitles.create(file, { keepMedia: true })` keeps the upload for 72
  hours (`mediaKept`, `mediaExpiresAt` on the project); `subtitles.burn()`, `getBurn()`,
  `waitBurn()`, `downloadBurn()` and `downloadBurnStream()` make and fetch the MP4. Free.
- **Webhooks.** `verifyWebhook(body, signature, secret, { toleranceSeconds })` checks the
  `X-Vekol-Signature` of a webhook request (Web Crypto, no client or key needed) and returns the
  typed `WebhookEvent`; `WebhookVerificationError` when it does not pass.
- Descriptions: OCR 3 credits (6 above 2 megapixels), a designed voice 20 credits.

## 0.2.2

- The dubbing description shows the current price: 250 credits per started minute through the
  API. No change in behaviour.

## 0.2.1

- Method descriptions and the README show the current prices: translation 1 credit per 150
  characters and spelling / grammar 1 per 200 (at least 2 per request), subtitle translation 6 per
  minute. No change in behaviour.

## 0.2.0

- Every call that spends credits (and `dub.updateLines`) sends an `Idempotency-Key`: a fresh
  random key per call, the same on each retry. Pass your own with `idempotencyKey`.
- **Retry rule changed:** with the key in place, timeouts, dropped connections and 5xx on paid
  calls are now retried automatically (within `maxRetries`). 409 `IDEMPOTENCY_IN_PROGRESS` is
  waited out for up to `idempotencyMaxWaitMs` (default 60 s).
- New `IdempotencyError` (`.code`: `IDEMPOTENCY_IN_PROGRESS`, `IDEMPOTENCY_NOT_REPLAYABLE`,
  `IDEMPOTENCY_KEY_REUSED`).
- Results carry `replayed: boolean` (true when the server answered from an earlier request).
- `UploadSource.replayable: false` marks a file that cannot be read twice; its request is not
  retried.

## 0.1.0

First release.

- Text-to-speech (`tts.create`, `tts.stream`), designed voices (`voices.create`), the built-in voice list.
- Speech-to-text: files (`stt.transcribe`), free previews (`stt.realtime`), live sessions over WebSocket (`stt.stream`, `stt.createStreamToken`).
- `translate`, `spell`, `grammar`, `ocr`.
- Subtitles and dubbing job APIs with automatic chunked upload, `wait()` and downloads.
- Typed errors, a retry rule that never repeats a call that may have been charged, per-call `timeoutMs` and `signal`.
- `maxCredits` on every paid call (`X-Vekol-Max-Credits`): the server refuses, without charging,
  a call whose real price is higher — `MaxCreditsExceededError` carries the price.
- Result files are downloaded only from the API's own host (plus hosts named in the
  `downloadHosts` option), over https.
- ESM and CommonJS builds with type declarations; no runtime dependencies.
