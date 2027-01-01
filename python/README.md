<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/Revge/vekol-sdk/main/assets/vekol-white.svg">
  <img src="https://raw.githubusercontent.com/Revge/vekol-sdk/main/assets/vekol-black.svg" alt="Vekol" width="300">
</picture>

</div>

# Vekol Python SDK

The official Python library for the [Vekol API](https://vekol.krd/developer/docs) — AI for the
Kurdish language: text-to-speech, speech-to-text, translation, spelling, grammar, OCR,
subtitles and dubbing.

```bash
pip install vekol                # everything except live speech-to-text
pip install 'vekol[realtime]'    # + live speech-to-text (adds the websockets package)
```

No `pip` command (common on macOS)? Use `python3 -m pip install vekol`.

Python 3.9 or newer. The only required dependency is `httpx`.

## Quick start

Create an API key at <https://vekol.krd/developer> and put it in the environment:

```bash
export VEKOL_API_KEY="vk_live_..."
```

```python
from vekol import Vekol

client = Vekol()  # reads VEKOL_API_KEY; or Vekol(api_key="vk_live_...")

speech = client.tts.create("سڵاو، ئەمە ڤەکۆڵە.")
speech.save("hello.wav")
print(speech.credits_charged, speech.credits_balance)
```

Every call has an asynchronous twin with the same names:

```python
import asyncio
from vekol import AsyncVekol

async def main():
    async with AsyncVekol() as client:
        speech = await client.tts.create("سڵاو، ئەمە ڤەکۆڵە.")
        speech.save("hello.wav")

asyncio.run(main())
```

Results that cost credits carry `credits_charged` and `credits_balance` (from the
`X-Vekol-Credits-Charged` / `X-Vekol-Credits-Balance` headers). `replayed` is `True` when the
server answered from a stored result instead of doing the work again (see [Retries](#retries)).

## Text to speech

```python
speech = client.tts.create(
    "[happy]سڵاو، بەخێربێیت[/happy] [pause 1s] چۆنیت؟",
    voice="aryan",        # a named voice, or a custom voice id; or use language="ckb" | "kmr" | "bad" | "ar" | "en" | "auto"
    quality="balanced",   # fast | balanced | high
    speed=1.0,            # 0.5 – 2.0
)
speech.audio          # bytes (WAV); bytes(speech) works too
speech.content_type   # "audio/wav"
speech.duration_ms    # synthesis time reported by the server
speech.save("out.wav")
```

1 credit per 150 characters, up to 20,000 characters.

**Kurmanji and Badini.** `language="kmr"` is Kurmanji, written in Latin letters (text typed in
Arabic letters is converted for you); `language="bad"` is Badini, written in Arabic letters. Seven
voices speak both — `baran`, `serhad`, `renas`, `welat`, `ciwan`, `berfin`, `zelal`. On their own
they speak Kurmanji; with `language="bad"` they speak Badini:

```python
client.tts.create("Silav, tu çawa yî?", voice="berfin")                # Kurmanji
client.tts.create("سلاڤ، تو چەوانی؟", voice="baran", language="bad")    # Badini
```

### Streaming

The audio arrives sentence by sentence, the first sound after about a second.

```python
with client.tts.stream("سڵاو، ئەمە ڤەکۆڵە.", voice="aryan", format="mp3") as stream:
    print(stream.content_type, stream.credits_charged)
    for chunk in stream:          # bytes
        player.feed(chunk)

# or straight to a file
client.tts.stream("سڵاو، ئەمە ڤەکۆڵە.", format="mp3").stream_to_file("hello.mp3")
```

`format` is `mp3` (default), `pcm` (raw signed 16-bit little-endian, mono; `stream.sample_rate`
gives the rate) or `wav`. Leaving the `with` block early stops the synthesis; the charge stays.
If synthesis fails after audio has started, the server cuts the connection and refunds the
charge — the SDK raises `APIConnectionError` and does not retry.

### Custom voices

```python
voice = client.voices.create("Narrator", gender="female", age="young adult", pitch="medium")   # 20 credits, once
client.tts.create("سڵاو", voice=voice.id).save("narrator.wav")
```

## Speech to text

```python
result = client.stt.transcribe("recording.mp3", language="ckb")   # a path, bytes, or a file object
print(result.text)

draft = client.stt.realtime(pcm_or_wav_bytes)   # POST /v1/stt/realtime: fast, free draft of a short clip
```

`language` is `ckb` (Sorani, default), `kmr` (Kurmanji — the text comes back in Latin letters),
`bad` (Badini — Arabic letters), `ar` or `en`. Nothing is detected for you: Kurmanji and Badini in
particular must be chosen, here and in live sessions. 5 credits per started minute.

### Live speech to text (WebSocket)

Needs `pip install 'vekol[realtime]'`. Send raw PCM — signed 16-bit little-endian, 16,000 Hz,
mono — at the speed of speech.

```python
with client.stt.stream(language="ckb", partials=True, silence_ms=600) as session:
    # send from another thread (or use AsyncVekol and a task): see examples/live_stt_from_wav.py
    session.send_audio(pcm_bytes)     # 20–100 ms per call is ideal
    session.commit()                  # optional: end the current phrase now
    session.end()                     # no more audio

    for event in session:
        if event.type == "partial":
            print("…", event.text)
        elif event.type == "final":
            print(event.utterance, event.start, event.end, event.text)
        elif event.type == "credits":
            print("charged so far:", event.charged, "balance:", event.balance)
        elif event.type == "error":
            print("error:", event.code, event.message, "fatal" if event.fatal else "session goes on")
        elif event.type == "closed":
            print("done:", event.seconds, "s,", event.credits, "credits")
```

Events are typed: `ReadyEvent`, `PartialEvent`, `FinalEvent`, `CreditsEvent`, `ErrorEvent`,
`ClosedEvent`. Iteration ends after `closed` or a fatal `error`; if the connection drops without
either, `APIConnectionError` is raised (`session.close_code` holds the close code).

For a browser, never ship the API key. Your server makes a one-time token (valid 60 seconds):

```python
token = client.stt.create_stream_token()
# give token.token to the browser → new WebSocket(f"{token.url}?token={token.token}")
```

## Translation, spelling, grammar, OCR

```python
print(client.translate("Hello, welcome", target="ckb"))        # source="auto" by default
print(client.spell("ئەمە دەقێكی نموونەیە"))
print(client.grammar("ئەمە دەقێكی نموونەیە"))
print(client.ocr("page.png"))

result = client.translate("Hello", target="ckb")
result.result, result.credits_charged, result.credits_balance
```

## Subtitles

A job: start it, wait, read each language.

```python
job = client.subtitles.create(
    "talk.mp4",
    language="auto",              # the spoken language
    translate=["ckb", "ar"],      # optional
    speakers=True,                # optional: tell the speakers apart
    on_progress=lambda sent, total: print(f"{sent}/{total}"),
)
job = client.subtitles.wait(job.id, timeout=3600)

srt = client.subtitles.track(job.id, "ckb", format="srt")        # str
track = client.subtitles.track(job.id, "original")               # SubtitleTrack with .cues
for cue in track.cues:
    print(cue.start, cue.end, cue.speaker, cue.text)

client.subtitles.translate(job.id, "en")     # one more language (charged)
client.subtitles.wait(job.id)
client.subtitles.list()
client.subtitles.delete(job.id)
```

Files above about 90 MB are uploaded in 8 MB pieces automatically (`chunked=True` forces it;
`client.subtitles.upload(path)` returns an `upload_id` for `create(upload_id=...)`).

`wait()` raises `JobFailedError` when the job failed (it was refunded; `error.job` is the job)
and `JobTimeoutError` when the time is up (the job keeps running — call `wait()` again).

5 credits per started minute plus 6 per minute for each translation. Kurmanji (`kmr`) and Badini
(`bad`) work as the spoken language and as translations — as the spoken language they must be
named (`language="kmr"`); detection does not find them.

### Burned-in subtitles

An MP4 with one language drawn into the picture. Free. The upload has to be kept for it, so say so
when you create the project:

```python
job = client.subtitles.create("talk.mp4", translate=["ckb"], keep_media=True)
job = client.subtitles.wait(job.id)            # job.media_kept, job.media_expires_at (72 hours)

client.subtitles.burn(
    job.id,
    "ckb",                # "original" (default) or any ready track
    size="medium",        # small | medium | large
    look="outline",       # outline | box (text on a dark band)
    position="bottom",    # bottom | top
    speakers=False,       # lead each speaker's turn with their name
)
burn = client.subtitles.wait_burn(job.id)      # SubtitleBurn: status, progress, url, error
client.subtitles.download_burn(job.id, "talk.ckb.burned.mp4")
```

`get_burn(job_id)` gives the state at any time (`status == "none"` when no burn was started). Video
only, up to 30 minutes; the API answers 400 (`BadRequestError`) when the project was not started
with `keep_media=True` and 429 (`RateLimitError`) while another burn of your organization is
running. `wait_burn()` raises `JobFailedError` when the burn failed. Like a dub, the file is
downloaded only from the API's own host and without the API key.

## Dubbing

```python
job = client.dub.create(
    "clip.mp4",
    target="ckb",
    voice="actor",            # actor (default) | native
    rights_accepted=True,     # required: YOU confirm you hold the rights to the content and its voices
)
job = client.dub.wait(job.id)
client.dub.download(job, "clip.ckb.mp4")

lines = client.dub.lines(job.id)
client.dub.update_lines(job.id, [{"id": lines.lines[0].id, "text": "سڵاو"}])   # free; only changed lines are voiced again
client.dub.wait(job.id)
client.dub.list()
client.dub.delete(job.id)
```

250 credits per started minute, refunded in full if the dub fails. `source` and `target` take
Kurmanji (`kmr`) and Badini (`bad`) too; as the spoken language they must be named
(`source="kmr"`), detection does not find them.

## Webhooks

Instead of polling, let Vekol tell you when a job is finished. Save one https address for your
organization on the [developer page](https://vekol.krd/developer); Vekol then POSTs a JSON event to
it whenever an API job finishes or fails:

```json
{ "id": "evt_…", "type": "subtitles.completed", "createdAt": "2027-01-15T08:00:00.000Z", "data": { … } }
```

| `type` | `data` | typed view |
|---|---|---|
| `subtitles.completed`, `subtitles.failed` | the project, as `subtitles.get()` returns it | `event.subtitle_job` |
| `subtitles.translation.completed`, `subtitles.translation.failed` | the project, plus `translation` | `event.subtitle_job`, `event.translation` |
| `subtitles.burn.completed`, `subtitles.burn.failed` | the project, plus `burn` | `event.subtitle_job`, `event.burn` (with `.language`) |
| `dub.completed`, `dub.failed` | the dub, as `dub.get()` returns it | `event.dub_job` |
| `webhook.test` | sent by the test button on the developer page | — |

Every request carries `X-Vekol-Event`, `X-Vekol-Delivery` and `X-Vekol-Signature`. Check the
signature with `verify_webhook` before you believe a request. It is a plain function: no client, no
API key, standard library only — just the signing secret (`whsec_…`) from the developer page.

```python
import os
from vekol import verify_webhook, WebhookVerificationError

SECRET = os.environ["VEKOL_WEBHOOK_SECRET"]
seen = set()   # use your database in production


def handle_vekol_webhook(raw_body: bytes, headers) -> int:
    """Returns the HTTP status to answer with. Works with any framework."""
    try:
        event = verify_webhook(raw_body, headers.get("X-Vekol-Signature"), SECRET)
    except WebhookVerificationError:
        return 400
    delivery = headers.get("X-Vekol-Delivery")   # the same for every retry of this event
    if delivery not in seen:
        seen.add(delivery)
        if event.type == "dub.completed":
            queue.enqueue("fetch_dub", event.dub_job.id)   # do the slow work later
    return 204
```

```python
# Flask
@app.post("/vekol/webhook")
def vekol_webhook():
    return "", handle_vekol_webhook(request.get_data(), request.headers)

# FastAPI
@app.post("/vekol/webhook")
async def vekol_webhook(request: Request):
    return Response(status_code=handle_vekol_webhook(await request.body(), request.headers))
```

- Pass the **raw** body (`request.get_data()` / `await request.body()`), not `request.json` put
  back into text: the signature is over the bytes that were sent.
- `verify_webhook(payload, signature, secret, tolerance=300)` checks the HMAC-SHA256 signature in
  constant time and refuses a time stamp more than `tolerance` seconds from now, so a recorded
  request cannot be played back later. It returns a `WebhookEvent` (`id`, `type`, `created_at`,
  `data`) or raises `WebhookVerificationError`.
- Answer with a 2xx within 10 seconds. Anything else is tried again after 30 seconds, 5 minutes and
  30 minutes, so the same event can arrive more than once: **de-duplicate on `X-Vekol-Delivery`**
  (or `event.id`) and do slow work after answering.
- **Keep a slow poll as a fallback** (say, `get()` every few minutes for jobs still open): if your
  server was down for all four attempts, the event is not sent again.
- The links in `data` (`fileUrl`, `burn.url`) are signed and short-lived; `dub.download(job_id, path)`
  and `subtitles.download_burn(job_id, path)` always fetch a fresh one.

The wire format is described in [docs/webhooks.md](https://github.com/Revge/vekol-sdk/blob/main/docs/webhooks.md).

## Spending limit

Put a ceiling on what one call may cost. If the call would cost more, the server charges nothing
and the SDK raises `MaxCreditsExceededError` (its `.credits` is what the call would have cost).

```python
client = Vekol(max_credits=50)                         # default for every paid call
client.tts.create(long_text, max_credits=200)          # this call only
client.dub.create("clip.mp4", target="ckb", rights_accepted=True, max_credits=600)

try:
    client.translate(text, target="ckb", max_credits=5)
except vekol.MaxCreditsExceededError as err:
    print("would cost", err.credits)
```

`max_credits` is a positive integer and is accepted by `tts.create`, `tts.stream`,
`stt.transcribe`, `translate`, `spell`, `grammar`, `ocr`, `voices.create`, `subtitles.create`,
`subtitles.translate` and `dub.create`. A limit on the call wins over the client's default;
`client.with_options(max_credits=None)` removes the default. The limit is sent as the
`X-Vekol-Max-Credits` header. `MaxCreditsExceededError` is not an `InsufficientCreditsError`
(your wallet may be full — the limit is yours), and it is never retried.

## Errors

```python
import vekol

try:
    client.tts.create("سڵاو")
except vekol.InsufficientCreditsError:
    ...
except vekol.RateLimitError as err:
    print(err.retry_after)
except vekol.EngineWarmingError:
    ...   # the engine was still starting after the waiting time
except vekol.APIStatusError as err:
    print(err.status, err.error_code, err.message, err.method, err.url)
except vekol.APIConnectionError:
    ...
```

| Error | When |
|---|---|
| `BadRequestError` | 400, 409, 413, 422 |
| `AuthenticationError` | 401 — missing or invalid key |
| `InsufficientCreditsError` | 402 |
| `MaxCreditsExceededError` | 402 with `MAX_CREDITS_EXCEEDED` — over your `max_credits` (`.credits`) |
| `IdempotencyError` | 422 `IDEMPOTENCY_KEY_REUSED`, 409 `IDEMPOTENCY_NOT_REPLAYABLE`, or 409 `IDEMPOTENCY_IN_PROGRESS` after waiting (a `BadRequestError`) |
| `PermissionDeniedError` | 403 — key scope or IP allow-list |
| `NotFoundError` | 404 |
| `RateLimitError` | 429 (`.retry_after`) |
| `EngineWarmingError` | 503 with `warming: true` |
| `ServerError` | other 5xx |
| `UnexpectedRedirectError` | any 3xx (never followed) |
| `APIConnectionError`, `APITimeoutError` | network trouble |
| `APIResponseValidationError` | an answer that is not what the contract says |
| `JobFailedError`, `JobTimeoutError` | from `wait()` and `wait_burn()` |
| `WebhookVerificationError` | `verify_webhook()` refused a request: bad or missing signature, old time stamp, not an event |

All inherit from `VekolError` and carry `status`, `message`, `error_code`, `method`, `url` and,
for paid calls, the `idempotency_key` that was sent. The API
key and signed tokens never appear in them.

## Retries

Every paid call is sent with an `Idempotency-Key` header: a fresh random key for each call you
make, the same key for every automatic retry of that call. The server runs and charges a key
once; the same key again returns the stored answer (`result.replayed` is `True`) — no second job,
no second charge. That makes a lost answer safe to ask for again.

| What happened | Retried automatically? |
|---|---|
| Could not connect (nothing was sent) | Yes |
| Timeout or broken connection after the request was sent | Yes — paid calls with the same key |
| `500`, `502`, `503`, `504`, `408` | Yes — paid calls with the same key |
| `429` | Yes. Waits what the server asks (`Retry-After` / `RateLimit` reset); if that is more than `max_retry_after` (60 s) the error is raised at once |
| `503` with `warming: true` | Yes, every `warming_interval` (5 s) for up to `warming_timeout` (120 s); does not count against `max_retries` |
| `409` `IDEMPOTENCY_IN_PROGRESS` (the first request with the key is still running) | Waits `Retry-After` and asks again, for up to about 60 s in total; then `IdempotencyError`. Does not count against `max_retries` |
| `422` `IDEMPOTENCY_KEY_REUSED`, `409` `IDEMPOTENCY_NOT_REPLAYABLE` | Never — `IdempotencyError` |
| Any other `4xx`, any `3xx` | Never |
| A TTS stream cut after audio started | Never |

Which calls carry a key: `tts.create`, `tts.stream`, `stt.transcribe`, `translate`, `spell`,
`grammar`, `ocr`, `voices.create`, `subtitles.create`, `subtitles.translate`, `dub.create`,
`dub.update_lines` and `subtitles.burn` (free, but a second start must not begin a second burn).
Calls without one are retried only where repeating is harmless anyway: every
`GET` and `DELETE`, one piece of a chunked upload and `stt.realtime`. Making a stream token carries
no key and is not repeated after it may have reached the server.

Retries use exponential backoff with jitter (0.5 s, 1 s, 2 s … capped at 8 s), at most
`max_retries` times (default 2).

```python
client = Vekol(max_retries=0)                         # no automatic retries
client = Vekol(warming_timeout=0)                     # raise EngineWarmingError at once
patient = client.with_options(timeout=300, max_retries=4)
```

### Your own key

Pass `idempotency_key=` (8–128 characters of `A-Z a-z 0-9 _ - : .`) to make a call safe to repeat
from YOUR code too — after a crash, from a queue worker, from a second process:

```python
job = client.dub.create("clip.mp4", target="ckb", rights_accepted=True,
                        idempotency_key=f"dub:{order_id}")
if job.replayed:
    print("this dub was already started; nothing new was charged")
```

When a call fails, the error carries the key it used, so you can ask again later without risking a
second charge:

```python
try:
    result = client.translate(text, target="ckb")
except vekol.APIConnectionError as err:
    result = client.translate(text, target="ckb", idempotency_key=err.idempotency_key)
```

Good to know:

- A key is remembered for 24 hours and belongs to one request. The same key with a different
  request is refused (`IdempotencyError`, `IDEMPOTENCY_KEY_REUSED`).
- **Never reuse a key for a different file.** For uploads the server can compare requests only by
  size and type, so it cannot always tell two files apart.
- A retry of an upload sends the same bytes again. Paths and bytes are read again; a stream that
  cannot be rewound is read into memory once (up to 95 MB) so it can be. If a file object can no
  longer be rewound when a retry is due, the call is not retried and the first error is raised.
- **Audio is not stored.** `tts.create` and `tts.stream` are retried with the same key like every
  paid call, and a retry can never be charged twice. But if the first attempt did finish on the
  server and only its answer was lost on the way, the server cannot send that audio again: the
  retry gets `409` `IDEMPOTENCY_NOT_REPLAYABLE` and the SDK raises `IdempotencyError`. It means:
  that request ran and was charged once, nothing was charged now, and the audio is gone — make
  the call again (a new request with a new key, charged) to get it. The same applies to a JSON
  answer larger than 256 KB.
- A request that failed releases its key, so a retry after a `5xx` runs normally and is charged once.
- A TTS stream is retried only before its first byte reaches you.

## Timeouts

`connect_timeout` 10 s, `timeout` (waiting for the answer) 120 s, `upload_timeout` 600 s for calls
that carry a file. All can be set on the client or with `with_options(...)`.

## Security

- The API key is read from `api_key=` or `VEKOL_API_KEY`, sent only in the `Authorization`
  header, and never appears in `repr()`, exceptions, logs or URLs (it is shown as `vk_live_…abcd`).
- `base_url` must be `https` (plain `http` only for `localhost` / `127.0.0.1`, for tests).
- TLS certificates are always verified; there is no switch to turn that off.
- Redirects are never followed (a redirect could carry the key to another host).
- Result files are downloaded only over https from the API's own host (or `download_hosts=[...]`),
  and the request for them does not carry the API key.
- Files are written only to paths you pass; no local path is ever derived from a server answer.
- Answers are read with size limits; large downloads go to disk, not to memory.
- `verify_webhook` compares signatures in constant time and never puts the signing secret in an
  error message. Keep that secret on your server, like the API key.
- Live sessions: the key goes in the handshake header (never the URL), every server message is
  validated, messages over 1 MB are refused.

See [SECURITY.md](SECURITY.md) to report a problem.

## Development

```bash
python -m venv .venv && . .venv/bin/activate
pip install -e '.[dev]'
python scripts/unasync.py     # regenerate vekol/_sync from vekol/_async after an edit
pytest
```

The blocking client (`vekol/_sync`) is generated from the asynchronous one (`vekol/_async`);
edit only `_async`. The tests run against a local stub server and never touch the real API.

## Licence

MIT © Revge

## Author

Developed by **Darvan Shvan** at [Vekol](https://vekol.krd), a product of [Revge](https://www.revge.com).
