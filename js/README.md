<p align="center">
  <a href="https://vekol.krd">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/Revge/vekol-sdk/main/assets/vekol-logo-white.png">
      <img src="https://raw.githubusercontent.com/Revge/vekol-sdk/main/assets/vekol-logo.png" alt="Vekol" width="260">
    </picture>
  </a>
</p>

# vekol

The official JavaScript / TypeScript SDK for the [Vekol API](https://vekol.krd/developer/docs) —
AI for the Kurdish language: text-to-speech, speech-to-text, translation, spelling, grammar,
OCR, subtitles and dubbing.

- No runtime dependencies. Works on Node.js 20+, Bun, Deno, edge runtimes and browsers.
- ESM and CommonJS, with types.
- Typed errors, safe retries, and the key is never printed.

```bash
npm install vekol
```

## Quick start

```ts
import { Vekol } from 'vekol';

const vekol = new Vekol(); // reads VEKOL_API_KEY; or new Vekol({ apiKey: 'vk_live_…' })

const { result, creditsCharged, creditsBalance } = await vekol.translate({
  text: 'Hello, welcome',
  target: 'ckb',
});
```

Get a key at [vekol.krd/developer](https://vekol.krd/developer). Every call that costs credits
returns `creditsCharged` and `creditsBalance` (from the API's `X-Vekol-Credits-*` headers).

## Text-to-speech

```ts
import { writeFile } from 'node:fs/promises';

const speech = await vekol.tts.create({
  text: '[happy]سڵاو، بەخێربێیت[/happy] [pause 1s] چۆنیت؟',
  voice: 'aryan',      // a voice name, or the id of one of your custom voices
  quality: 'balanced', // 'fast' | 'balanced' | 'high'
  speed: 1,            // 0.5 – 2.0
});
await writeFile('hello.wav', new Uint8Array(speech.audio)); // speech.contentType === 'audio/wav'
```

Without `voice`, set `language` (`ckb` default, `ar`, `en`, `auto`). `[emotion]…[/emotion]` tags
(happy, sad, angry, whisper, formal, surprised, questioning) work with the `aryan` voice;
`[pause 2s]` works with every voice. 1 credit per 150 characters, up to 20,000 characters.

**Streaming** — the first sound arrives after about a second, whatever the length of the text:

```ts
const { stream, contentType, sampleRate } = await vekol.tts.stream({
  text: longText,
  voice: 'shilan',
  format: 'mp3', // 'mp3' (default) | 'pcm' (raw 16-bit mono) | 'wav'
});
for await (const chunk of stream) player.write(chunk); // a ReadableStream<Uint8Array>
```

Charged once when the stream starts. If it breaks midway, reading throws `APIConnectionError`
and the API refunds the charge. Cancelling the stream stops the synthesis; the charge stays.

**Voices** — `vekol.voices.list({ language: 'ckb' })` returns the built-in voices (id, language,
gender, style) without a request. Design your own voice (a flat credit charge):

```ts
const voice = await vekol.voices.create({ name: 'Narrator', gender: 'female', age: 'young adult', pitch: 'medium' });
await vekol.tts.create({ text: 'سڵاو', voice: voice.id });
```

## Speech-to-text

```ts
const { text } = await vekol.stt.transcribe('./meeting.mp3', { language: 'ckb' }); // 'ckb' | 'ar' | 'en'
```

A file can be a path (Node, Bun, Deno), a `Blob` / `File`, an `ArrayBuffer` or a `Uint8Array`
(pass `{ filename }` with raw bytes when you know it). Up to 25 MB and 10 minutes; 5 credits per
started minute. `vekol.stt.realtime(clip)` gives a fast, rough, free draft of a short clip.

**Live** — a WebSocket session for a microphone:

```ts
import WebSocket from 'ws'; // Node < 22 has no built-in WebSocket
const vekol = new Vekol({ WebSocket });

const session = await vekol.stt.stream({ language: 'ckb', partials: true, silenceMs: 600 });
session.on('partial', (e) => show(e.text));           // a draft; replaces the last one of e.utterance
session.on('final', (e) => save(e.text, e.start, e.end));
session.on('credits', (e) => console.log(e.charged, e.balance));
session.on('error', (err) => console.error(err.code, err.message));

await session.ready;
microphone.on('data', (pcm) => session.sendAudio(pcm)); // 16 kHz, mono, signed 16-bit PCM
// …
const summary = await session.end(); // { seconds, credits } — or session.close() to stop at once
```

Or read it as a stream of messages: `for await (const message of session) { … }` (it throws
the session's error if it ended badly). Send audio at the speed of speech; for files use
`transcribe`. 5 credits per started minute of speech; the first minute is charged on opening.

**In a browser** the key must stay on your server. The server calls
`vekol.stt.createStreamToken()` (a token that works once, for 60 seconds) and the browser opens
the session with it: `new Vekol().stt.stream({ token })`. See
[`examples/live-stt-browser.md`](examples/live-stt-browser.md).

## Translate, spelling, grammar, OCR

```ts
await vekol.translate({ text: 'Hello', target: 'ckb', source: 'en' }); // → { result }
await vekol.spell('ئەمە دەقێكی نموونەیە');                             // → { result }
await vekol.grammar('ئەمە دەقێكی نموونەیە');                           // → { result }
await vekol.ocr('./page.png');                                         // → { result }
```

## Subtitles

A job: start it, wait, read each language.

```ts
const job = await vekol.subtitles.create('./talk.mp4', {
  language: 'ckb',           // spoken language; default: detect
  translate: ['en', 'ar'],
  speakers: true,            // tell the speakers apart
  onProgress: ({ loaded, total }) => {},
});
const done = await vekol.subtitles.wait(job.id);
const srt = await vekol.subtitles.track(job.id, 'en', { format: 'srt' });    // 'srt' | 'vtt' | 'txt' → string
const { cues } = await vekol.subtitles.track(job.id, 'original');            // json → cues with times
await vekol.subtitles.translate(job.id, 'fa');                               // one more language later
```

Also `get(id)`, `list()`, `delete(id)`. Files above about 90 MB are uploaded in 8 MB pieces
automatically. Up to 60 minutes; 5 credits per started minute plus 3 per minute per translation,
refunded if the job fails.

## Dubbing

```ts
const job = await vekol.dub.create('./clip.mp4', {
  target: 'ckb',
  voice: 'actor',        // each speaker's own voice (default) | 'native'
  rightsAccepted: true,  // you confirm you hold the rights to the content and the voices in it
});
const done = await vekol.dub.wait(job.id);
const { data, contentType } = await vekol.dub.download(done); // or downloadStream(done) for big files

const { lines } = await vekol.dub.lines(job.id);
await vekol.dub.updateLines(job.id, [{ id: lines[0].id, text: 'سڵاو' }]); // re-voices those lines, free
```

Also `get(id)`, `list()`, `delete(id)`. Up to 15 minutes; 150 credits per started minute, refunded
in full if the dub fails. The result is kept for 72 hours. Needs a key with the `tts` scope.

`wait()` takes `{ pollIntervalMs, timeoutMs, signal, onProgress }`; it throws `JobFailedError`
when the job failed and `APITimeoutError` when the time is up (the job keeps running).

## Errors

Everything thrown is a `VekolError` with `status` and `code` where they exist.

| class | when |
|---|---|
| `AuthenticationError` | 401 — missing, wrong or revoked key |
| `PermissionDeniedError` | 403 — the key lacks the scope, or the IP is not allowed |
| `InsufficientCreditsError` | 402 — not enough credits |
| `MaxCreditsExceededError` | 402 `MAX_CREDITS_EXCEEDED` — the call would cost more than your `maxCredits`; nothing was charged; `.credits` is the price |
| `RateLimitError` | 429 — `retryAfter` in seconds |
| `EngineWarmingError` | 503 `{warming:true}` — an engine is starting (about 2 minutes) |
| `BadRequestError` | 400 / 413 / 422 — the request is wrong or too large |
| `NotFoundError` | 404 |
| `ServerError` | other 5xx |
| `APIConnectionError` | no usable answer: DNS, reset, refused redirect, a cut stream |
| `APITimeoutError` | the request, or a `wait()`, ran out of time |
| `JobFailedError` | a subtitle or dub job ended as `failed` (`.job` has it) |

## Timeouts, cancelling, retries

Every method takes `timeoutMs` (one attempt; default 120 s, 10 minutes for uploads), `signal`
(an `AbortSignal`) and `maxRetries` (default 2). Client-wide: `new Vekol({ timeoutMs, maxRetries,
warmingMaxWaitMs })`.

**A spending limit per call.** Every call that costs credits takes `maxCredits` (a whole number
above 0). It is sent as `X-Vekol-Max-Credits`; the server works out the real price — it measures
the audio or video itself — and if that is higher it charges nothing and the call throws
`MaxCreditsExceededError`:

```ts
try {
  await vekol.dub.create('./clip.mp4', { target: 'ckb', rightsAccepted: true, maxCredits: 600 });
} catch (err) {
  if (err instanceof MaxCreditsExceededError) console.log(`would cost ${err.credits} credits`);
}
```

**The retry rule.** The SDK retries by itself, with exponential backoff and jitter, only when
doing so cannot charge you twice:

| what happened | calls that spend credits or start a job | reads, deletes, upload pieces, free calls |
|---|---|---|
| 429 rate limit | retried (waits `Retry-After`; if that is over 60 s the error is thrown at once) | retried |
| 503 engine warming | retried, for up to `warmingMaxWaitMs` (default 3 minutes) | retried |
| request never left this machine (DNS failure, connection refused, connect timeout) | retried | retried |
| connection dropped, our timeout, any other 5xx | **not retried** | retried |
| 400, 401, 402 (also over `maxCredits`), 403, 404, 413, a redirect | never | never |

The rate limiter and the engine check answer before any work is done, so those are safe to send
again. After a dropped connection, a timeout or a 5xx the server may already have accepted a
charged call, so the SDK hands the error to you instead of risking a second charge or a second
job: look (`list()`, your balance) and decide. The API refunds failed work on its side.

## Security

- The key is read from `apiKey` or `VEKOL_API_KEY`, kept in a private field, and masked
  (`vk_live_…abcd`) in `toString()`, `JSON.stringify`, `console.log` and error messages.
- `baseURL` must be https (http only for localhost). Redirects are refused. The key is sent
  only to the API's own origin and is never put in a URL.
- A result file (`dub.download`) is fetched only from the API's own host, over https — a link
  in a server answer cannot send the SDK to another machine. If your files are served from
  another host, name it: `new Vekol({ downloadHosts: ['files.example.com'] })` (that host
  never sees the key).
- In a browser, building the client with a key throws unless you pass
  `dangerouslyAllowBrowser: true`. Do not ship keys to browsers; proxy through your server.
- Text coming back from the API (transcripts, OCR, subtitles) is data made from your users'
  files. Treat it as untrusted wherever it goes next.

More in [SECURITY.md](SECURITY.md). Report problems to info@vekol.krd.

## Runtimes

- **Node.js 20+** — everything. Live speech-to-text needs `ws` on Node 20 (no built-in WebSocket).
- **Bun, Deno, Node 22+** — everything. Without an injected `WebSocket`, the live client cannot
  set a header on the built-in WebSocket, so it first fetches a one-time token for you.
- **Edge runtimes** — everything except file paths (pass a `Blob` or bytes).
- **Browsers** — live speech-to-text with a token. Other calls need a key, so make them from
  your server.

## License

MIT © Revge

## Author

Developed by **Darvan Shvan** at [Vekol](https://vekol.krd) (Revge).
