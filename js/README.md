<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/Revge/vekol-sdk/main/assets/vekol-white.svg">
  <img src="https://raw.githubusercontent.com/Revge/vekol-sdk/main/assets/vekol-black.svg" alt="Vekol" width="300">
</picture>

</div>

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

Without `voice`, set `language`: `ckb` (Sorani, default), `kmr` (Kurmanji), `bad` (Badini), `ar`,
`en` or `auto`. `[emotion]…[/emotion]` tags (happy, sad, angry, whisper, formal, surprised,
questioning) work with the `aryan` voice; `[pause 2s]` works with every voice. 1 credit per 150
characters, up to 20,000 characters.

**Kurmanji and Badini.** Kurmanji is written in Latin letters (text typed in Arabic letters is
converted for you); Badini in Arabic letters. Seven voices speak both: `baran`, `serhad`, `renas`,
`welat`, `ciwan`, `berfin`, `zelal`. On their own they speak Kurmanji; with `language: 'bad'` they
speak Badini:

```ts
await vekol.tts.create({ text: 'Silav, tu çawa yî?', voice: 'berfin' });             // Kurmanji
await vekol.tts.create({ text: 'سلاڤ، تو چەوانی؟', voice: 'baran', language: 'bad' }); // Badini
```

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
gender, style) without a request; languages are `ckb`, `kmr`, `bad`, `en` and `ar` (the Badini
list is the Kurmanji voices). Design your own voice (20 credits, once):

```ts
const voice = await vekol.voices.create({ name: 'Narrator', gender: 'female', age: 'young adult', pitch: 'medium' });
await vekol.tts.create({ text: 'سڵاو', voice: voice.id });
```

## Speech-to-text

```ts
const { text } = await vekol.stt.transcribe('./meeting.mp3', { language: 'ckb' });
```

`language` is `ckb` (Sorani, default), `kmr` (Kurmanji — the text comes back in Latin letters),
`bad` (Badini — Arabic letters), `ar` or `en`. Nothing is detected for you: Kurmanji and Badini
in particular must be chosen, here and in live sessions.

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
automatically. Up to 60 minutes; 5 credits per started minute plus 6 per minute per translation,
refunded if the job fails. Kurmanji (`kmr`) and Badini (`bad`) work as the spoken language and as
translations — as the spoken language they must be named; detection does not find them.

**Burned-in subtitles** — an MP4 with one language drawn into the picture. Free. The upload has
to be kept for it, so say so when you create the project:

```ts
const job = await vekol.subtitles.create('./talk.mp4', { translate: ['ckb'], keepMedia: true });
await vekol.subtitles.wait(job.id);             // job.mediaKept, job.mediaExpiresAt (72 hours)

await vekol.subtitles.burn(job.id, {
  language: 'ckb',      // 'original' or any ready track
  size: 'medium',       // 'small' | 'medium' | 'large'
  look: 'outline',      // 'outline' | 'box' (text on a dark band)
  position: 'bottom',   // 'bottom' | 'top'
  speakers: false,      // lead each speaker's turn with their name
});
const burn = await vekol.subtitles.waitBurn(job.id);                // { status, progress, url, error }
const { data } = await vekol.subtitles.downloadBurn(burn);          // or downloadBurnStream(burn) for big files
```

`getBurn(id)` gives the state at any time (`status: 'none'` when no burn was started). Video
only, up to 30 minutes; the API answers 400 when the project was not started with `keepMedia`
and 429 while another burn of your organization is running. `waitBurn()` throws `JobFailedError`
when the burn failed.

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

Also `get(id)`, `list()`, `delete(id)`. Up to 15 minutes; 250 credits per started minute, refunded
in full if the dub fails. The result is kept for 72 hours. Needs a key with the `tts` scope.
`source` and `target` take Kurmanji (`kmr`) and Badini (`bad`) too; as the spoken language they
must be named (`source: 'kmr'`), detection does not find them.

`wait()` takes `{ pollIntervalMs, timeoutMs, signal, onProgress }`; it throws `JobFailedError`
when the job failed and `APITimeoutError` when the time is up (the job keeps running).

## Webhooks

Instead of polling, let Vekol tell you when a job is finished. Save one https address for your
organization on the [developer page](https://vekol.krd/developer); Vekol then POSTs a JSON event
to it whenever an API job finishes or fails:

```json
{ "id": "evt_…", "type": "subtitles.completed", "createdAt": "2027-01-15T08:00:00.000Z", "data": { … } }
```

| `type` | `data` |
|---|---|
| `subtitles.completed`, `subtitles.failed` | the project, as `subtitles.get()` returns it |
| `subtitles.translation.completed`, `subtitles.translation.failed` | the project, plus `translation` (the language) |
| `subtitles.burn.completed`, `subtitles.burn.failed` | the project, plus `burn: { status, progress, url, error, language }` |
| `dub.completed`, `dub.failed` | the dub, as `dub.get()` returns it |
| `webhook.test` | sent by the test button on the developer page |

Every request carries `X-Vekol-Event`, `X-Vekol-Delivery` and `X-Vekol-Signature`. Check the
signature with `verifyWebhook` before you believe a request — it needs no client and no API key,
only the signing secret (`whsec_…`) shown on the developer page:

```ts
import { createServer } from 'node:http';
import { verifyWebhook, WebhookVerificationError } from 'vekol';

const seen = new Set<string>(); // use your database in production

createServer(async (req, res) => {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk);
  try {
    // The RAW body, exactly as it arrived — not a parsed-and-stringified object.
    const event = await verifyWebhook(Buffer.concat(chunks), req.headers['x-vekol-signature'] as string, process.env.VEKOL_WEBHOOK_SECRET!);
    const delivery = req.headers['x-vekol-delivery'] as string; // the same for every retry of this event
    if (!seen.has(delivery)) {
      seen.add(delivery);
      if (event.type === 'dub.completed') queue.add({ dubId: event.data.id }); // do the slow work later
    }
    res.writeHead(204).end();
  } catch (err) {
    res.writeHead(err instanceof WebhookVerificationError ? 400 : 500).end();
  }
}).listen(3000);
```

With a fetch-style handler (Next.js, Hono, Cloudflare Workers, Deno, Bun) it is one line:
`const event = await verifyWebhook(await request.text(), request.headers.get('x-vekol-signature'), secret);`

- `verifyWebhook(body, signature, secret, { toleranceSeconds })` checks the HMAC-SHA256 signature
  in constant time and refuses a time stamp more than 300 seconds from now (change it with
  `toleranceSeconds`), so a recorded request cannot be played back later. It returns the typed
  event or throws `WebhookVerificationError`.
- Answer with a 2xx within 10 seconds. Anything else is tried again after 30 seconds, 5 minutes
  and 30 minutes, so the same event can arrive more than once: **de-duplicate on
  `X-Vekol-Delivery`** (or `event.id`) and do slow work after answering.
- **Keep a slow poll as a fallback** (say, `get()` every few minutes for jobs still open): if your
  server was down for all four attempts, the event is not sent again.
- The links in `data` (`fileUrl`, `burn.url`) are signed and short-lived. Download with
  `dub.download(event.data)` / `subtitles.downloadBurn(event.data.burn)`, or fetch the job again
  for a fresh link.

The wire format is described in [docs/webhooks.md](https://github.com/Revge/vekol-sdk/blob/main/docs/webhooks.md).

## Errors

Everything thrown is a `VekolError` with `status` and `code` where they exist.

| class | when |
|---|---|
| `AuthenticationError` | 401 — missing, wrong or revoked key |
| `PermissionDeniedError` | 403 — the key lacks the scope, or the IP is not allowed |
| `InsufficientCreditsError` | 402 — not enough credits |
| `MaxCreditsExceededError` | 402 `MAX_CREDITS_EXCEEDED` — the call would cost more than your `maxCredits`; nothing was charged; `.credits` is the price |
| `RateLimitError` | 429 — `retryAfter` in seconds |
| `IdempotencyError` | 409 / 422 about an idempotency key — `.code` is `IDEMPOTENCY_IN_PROGRESS`, `IDEMPOTENCY_NOT_REPLAYABLE` or `IDEMPOTENCY_KEY_REUSED` |
| `EngineWarmingError` | 503 `{warming:true}` — an engine is starting (about 2 minutes) |
| `BadRequestError` | 400 / 413 / 422 — the request is wrong or too large |
| `NotFoundError` | 404 |
| `ServerError` | other 5xx |
| `APIConnectionError` | no usable answer: DNS, reset, refused redirect, a cut stream |
| `APITimeoutError` | the request, or a `wait()`, ran out of time |
| `JobFailedError` | a subtitle job, a dub or a burned-in video ended as `failed` (`.job` has it) |
| `WebhookVerificationError` | `verifyWebhook()` refused a request: bad or missing signature, old time stamp, not an event |

## Timeouts, cancelling, retries

Every method takes `timeoutMs` (one attempt; default 120 s, 10 minutes for uploads), `signal`
(an `AbortSignal`), `maxRetries` (default 2) and `idempotencyKey`. Client-wide: `new Vekol({ timeoutMs, maxRetries,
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

**The retry rule.** The SDK retries by itself, with exponential backoff and jitter, and a retry
can never charge you twice. Every call that costs credits (and `dub.updateLines`, `subtitles.burn`) carries an
`Idempotency-Key`: a fresh random key for each call you make, and the same key on every retry of
that call. The server answers a repeated key from the first request — no second job, no second
charge — and the result then has `replayed: true`.

| what happened | calls that spend credits | reads, deletes, upload pieces, free calls |
|---|---|---|
| 429 rate limit | retried (waits `Retry-After`; if that is over 60 s the error is thrown at once) | retried |
| 503 engine warming | retried, for up to `warmingMaxWaitMs` (default 3 minutes) | retried |
| connection dropped, our timeout, any other 5xx | retried with the same key, up to `maxRetries` | retried |
| 409 `IDEMPOTENCY_IN_PROGRESS` (the first attempt is still running) | asked again after `Retry-After`, for up to `idempotencyMaxWaitMs` (default 60 s), then `IdempotencyError` | — |
| 409 `IDEMPOTENCY_NOT_REPLAYABLE`, 422 `IDEMPOTENCY_KEY_REUSED` | never — `IdempotencyError` | — |
| 400, 401, 402 (also over `maxCredits`), 403, 404, 413, a redirect | never | never |

Things to know:

- **Audio is not kept by the server.** If the first attempt of `tts.create` / `tts.stream`
  finished on the server but its answer was lost on the way (a dropped connection, a timeout),
  the retry is answered with `IDEMPOTENCY_NOT_REPLAYABLE`: the SDK throws an `IdempotencyError`
  saying that the first attempt completed and was charged but its audio is gone. Nothing is
  charged for the retry; call the method again (a new key) to get the audio. JSON answers —
  everything else — are stored and replayed.
- **A stream is only retried before its first byte.** Once `tts.stream()` has returned, a break
  in the stream goes to you (`APIConnectionError`); it is never restarted behind your back.
- **Uploads are retried with the same bytes.** The file is read once and that copy is sent
  again. If you pass an `UploadSource` with `replayable: false`, its request is sent once and
  not retried after a failure.
- **Your own key.** Pass `idempotencyKey` (8–128 characters of `A-Z a-z 0-9 _ - : .`) to make
  a call repeatable across processes or restarts — for example an order id. Keys are remembered
  for 24 hours. Never reuse a key for a different request or a different file: for uploads the
  server can only compare size and type. Reusing one for different content gives
  `IDEMPOTENCY_KEY_REUSED`.
- **Old servers.** A server that does not know `Idempotency-Key` ignores it, and there a
  retried call could be charged twice. `api.vekol.krd` supports it; if you point `baseURL` at
  something older, set `maxRetries: 0`.
- If a runtime has no secure random source, no key can be made and paid calls are then not
  retried after a timeout, drop or 5xx.

## Security

- The key is read from `apiKey` or `VEKOL_API_KEY`, kept in a private field, and masked
  (`vk_live_…abcd`) in `toString()`, `JSON.stringify`, `console.log` and error messages.
- `baseURL` must be https (http only for localhost). Redirects are refused. The key is sent
  only to the API's own origin and is never put in a URL.
- A result file (`dub.download`, `subtitles.downloadBurn`) is fetched only from the API's own host, over https — a link
  in a server answer cannot send the SDK to another machine. If your files are served from
  another host, name it: `new Vekol({ downloadHosts: ['files.example.com'] })` (that host
  never sees the key).
- `verifyWebhook` compares signatures in constant time (Web Crypto) and never puts the signing
  secret in an error message. Keep the secret on your server, like the API key.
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

Developed by **Darvan Shvan** at [Vekol](https://vekol.krd), a product of [Revge](https://www.revge.com).
