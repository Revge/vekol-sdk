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
`X-Vekol-Credits-Charged` / `X-Vekol-Credits-Balance` headers).

## Text to speech

```python
speech = client.tts.create(
    "[happy]سڵاو، بەخێربێیت[/happy] [pause 1s] چۆنیت؟",
    voice="aryan",        # a named voice, or a custom voice id; or use language="ckb" | "ar" | "en" | "auto"
    quality="balanced",   # fast | balanced | high
    speed=1.0,            # 0.5 – 2.0
)
speech.audio          # bytes (WAV); bytes(speech) works too
speech.content_type   # "audio/wav"
speech.duration_ms    # synthesis time reported by the server
speech.save("out.wav")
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
voice = client.voices.create("Narrator", gender="female", age="young adult", pitch="medium")
client.tts.create("سڵاو", voice=voice.id).save("narrator.wav")
```

## Speech to text

```python
result = client.stt.transcribe("recording.mp3", language="ckb")   # a path, bytes, or a file object
print(result.text)

draft = client.stt.realtime(pcm_or_wav_bytes)   # POST /v1/stt/realtime: fast, free draft of a short clip
```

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
| `PermissionDeniedError` | 403 — key scope or IP allow-list |
| `NotFoundError` | 404 |
| `RateLimitError` | 429 (`.retry_after`) |
| `EngineWarmingError` | 503 with `warming: true` |
| `ServerError` | other 5xx |
| `UnexpectedRedirectError` | any 3xx (never followed) |
| `APIConnectionError`, `APITimeoutError` | network trouble |
| `APIResponseValidationError` | an answer that is not what the contract says |
| `JobFailedError`, `JobTimeoutError` | from `wait()` |

All inherit from `VekolError` and carry `status`, `message`, `error_code`, `method`, `url`. The API
key and signed tokens never appear in them.

## Retries

The rule is built around one question: **could the call have been charged?**

| What happened | Retried automatically? |
|---|---|
| Could not connect (nothing was sent) | Yes, every call |
| `429` | Yes, every call — the limiter answers before any work. Waits what the server asks (`Retry-After` / `RateLimit` reset); if that is more than `max_retry_after` (60 s) the error is raised at once |
| `503` with `warming: true` | Yes, every call — answered before any charge. Retried every `warming_interval` (5 s) for up to `warming_timeout` (120 s); does not count against `max_retries` |
| Timeout or broken connection **after** the request was sent | Only calls that are safe to repeat |
| `500`, `502`, `503` (not warming), `504`, `408` | Only calls that are safe to repeat |
| Any other `4xx`, any `3xx` | Never |
| A TTS stream cut after audio started | Never |

Safe to repeat: every `GET` and `DELETE`, one piece of a chunked upload (the server ignores a
piece it already has) and `stt.realtime` (free). **Not** safe to repeat, so never retried once the
request may have reached the server: TTS, STT, translate, spell, grammar, OCR, creating a voice,
starting a subtitle or dub job, adding a translation, editing dub lines. After a timeout or a 5xx
on one of those the server may still have done — and charged — the work, and a second attempt
could be charged again; you get the error and decide.

Retries use exponential backoff with jitter (0.5 s, 1 s, 2 s … capped at 8 s), at most
`max_retries` times (default 2).

```python
client = Vekol(max_retries=0)                         # no automatic retries
client = Vekol(warming_timeout=0)                     # raise EngineWarmingError at once
patient = client.with_options(timeout=300, max_retries=4)
```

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
