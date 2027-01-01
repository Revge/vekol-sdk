# Vekol streaming API (contract)

Base URL `https://api.vekol.krd`. Auth on every call: `Authorization: Bearer vk_live_…`
(`x-api-key` is also accepted). Errors are JSON:
`{"success":false,"message":"…","errorCode":"…"}` with the usual status codes
(400, 401, 402 not enough credits, 403 scope / IP, 413, 429, 503 `{"warming":true}`
while an engine starts — retry after a few seconds).

## 1. Streaming text-to-speech — `POST /v1/tts/stream` (scope `tts`)

JSON body — the same fields as `POST /v1/tts`, plus `format`:

| field | type | notes |
|---|---|---|
| `text` | string, required | ≤ 20,000 chars; `[happy]…[/happy]`, `[pause 1s]` tags as in `/v1/tts` |
| `voice` | string | a voice name (`aryan`, `shilan`, `baran`, `grace`, …) or a custom voice id |
| `language` | string | `ckb` (Sorani, default) \| `kmr` (Kurmanji, Latin letters) \| `bad` (Badini, Arabic letters) \| `ar` \| `en` \| `auto` — a named voice sets the language itself, except that the Kurmanji voices (`baran`, `serhad`, `renas`, `welat`, `ciwan`, `berfin`, `zelal`) speak Badini with `bad` |
| `quality` | string | `fast` \| `balanced` \| `high` |
| `speed` | number | 0.5 – 2.0 |
| `format` | string | `mp3` (default) \| `pcm` \| `wav` |

Response `200`, sent in pieces as each sentence is ready (first sound after about one
second, whatever the length of the text):

- `mp3` → `Content-Type: audio/mpeg` (mono, 64 kbit/s)
- `pcm` → `Content-Type: audio/pcm;rate=<hz>;channels=1` — raw signed 16-bit little-endian
- `wav` → `Content-Type: audio/wav` — a WAV header with an open-ended length, then PCM

Headers: `X-Vekol-Credits-Charged`, `X-Vekol-Credits-Balance`, `X-Vekol-Sample-Rate`.

Price: the same as `/v1/tts` (1 credit per 150 characters), charged once when the stream
starts. Anything that goes wrong BEFORE the first byte is a normal JSON error and costs
nothing. If synthesis fails after audio has started, the connection is cut (it does not
end cleanly) and the whole charge is refunded. Closing the connection early stops the
synthesis; the charge stays.

## 2. Live speech-to-text — WebSocket `wss://api.vekol.krd/v1/stt/stream` (scope `stt`)

### Connecting

- Server side: send `Authorization: Bearer vk_live_…` on the WebSocket handshake.
- Browser (cannot set headers): your server calls `POST /v1/stt/stream/token`
  (normal API-key auth, no body) → `{"success":true,"data":{"token":"…","expiresIn":60,
  "url":"wss://api.vekol.krd/v1/stt/stream"}}`; the browser connects to
  `…/v1/stt/stream?token=<token>`. A token works once and for 60 seconds. Never put the
  API key itself in a browser or in a URL.

Query parameters: `language` = `ckb` (default) | `kmr` | `bad` | `ar` | `en` (Kurmanji and
Badini are never detected — choose them); `partials` = `true`
(default) | `false`; `silence_ms` = 300 – 2000 (default 600) — the pause that ends a
phrase.

A refused handshake is a plain HTTP answer (401, 403, 429, 503) — no WebSocket.

### Client → server

- **Binary messages**: audio, raw PCM signed 16-bit little-endian, 16,000 Hz, mono. Any
  message size up to 64 KB; 20–100 ms per message is ideal. Send at the speed of speech
  (a live microphone); audio sent much faster than real time is refused — use
  `POST /v1/stt` for files.
- **Text messages** (JSON): `{"type":"commit"}` — end the current phrase now;
  `{"type":"end"}` — no more audio: finish the open phrase, send the last results, close.

### Server → client (JSON text messages)

| message | meaning |
|---|---|
| `{"type":"ready","sessionId":"…","sampleRate":16000,"language":"ckb","maxSeconds":3600}` | send audio now |
| `{"type":"partial","utterance":1,"text":"…"}` | the phrase so far — replaces the previous partial of the same `utterance` |
| `{"type":"final","utterance":1,"text":"…","start":1.24,"end":4.9}` | the finished phrase; times in seconds since the session began |
| `{"type":"credits","charged":10,"balance":4990}` | sent each time credits are charged (`charged` = session total) |
| `{"type":"error","code":"…","message":"…"}` | followed by a close, except `transcription_failed` (that one phrase was lost; the session goes on) |
| `{"type":"closed","seconds":93.4,"credits":10}` | last message of a session that ended with `end` |

Error codes: `insufficient_credits`, `warming` (engine starting — reconnect in a few
seconds; nothing was charged), `too_fast`, `idle` (30 s without audio), `max_duration`,
`bad_message`, `busy`, `transcription_failed`, `server_error`, `shutting_down`.

Close codes: `1000` normal, `1001` server restarting (reconnect), `1008` a limit or a bad
message, `1011` server error, `4402` not enough credits, `4503` engine warming up.

### Price and limits

5 credits per started minute of transcribed speech (silence is free); the first minute is
charged when the session opens. A few concurrent sessions per key (the server answers the
handshake with 429 beyond that), sessions end after one hour — reconnect to continue.

Partials are quick drafts; the `final` of a phrase is the accurate text and may differ.
