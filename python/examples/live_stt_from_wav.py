"""Live speech to text, fed from a WAV file at the speed of speech.

    pip install 'vekol[realtime]'
    python examples/live_stt_from_wav.py speech.wav [ckb|ar|en]

The WAV must be 16,000 Hz, mono, 16-bit (convert one with:
    ffmpeg -i in.mp3 -ar 16000 -ac 1 -c:a pcm_s16le speech.wav ).
A real application sends microphone audio the same way.
"""

import asyncio
import sys
import wave

from vekol import AsyncVekol

FRAME_MS = 50  # 20–100 ms per message is ideal


async def main(path: str, language: str) -> None:
    with wave.open(path, "rb") as wav:
        if (wav.getframerate(), wav.getnchannels(), wav.getsampwidth()) != (16000, 1, 2):
            sys.exit("The WAV must be 16,000 Hz, mono, 16-bit.")
        pcm = wav.readframes(wav.getnframes())

    step = 16000 * 2 * FRAME_MS // 1000  # bytes per frame

    async with AsyncVekol() as client:
        async with client.stt.stream(language=language) as session:

            async def speak() -> None:
                loop = asyncio.get_running_loop()
                started = loop.time()
                for i, offset in enumerate(range(0, len(pcm), step)):
                    await session.send_audio(pcm[offset : offset + step])
                    # Pace against the clock so the audio is never faster than real time.
                    await asyncio.sleep(max(0.0, started + (i + 1) * FRAME_MS / 1000 - loop.time()))
                await session.end()

            sender = asyncio.ensure_future(speak())
            try:
                async for event in session:
                    if event.type == "ready":
                        print(f"[session {event.session_id}, up to {event.max_seconds} s]")
                    elif event.type == "partial":
                        print(f"\r… {event.text}", end="", flush=True)
                    elif event.type == "final":
                        print(f"\r[{event.start:6.2f} – {event.end:6.2f}] {event.text}")
                    elif event.type == "credits":
                        print(f"[credits charged so far: {event.charged}, balance: {event.balance}]")
                    elif event.type == "error":
                        print(f"\n[error {event.code}: {event.message}]")
                    elif event.type == "closed":
                        print(f"[closed: {event.seconds:.1f} s, {event.credits} credits]")
            finally:
                sender.cancel()


if __name__ == "__main__":
    if len(sys.argv) < 2:
        sys.exit("usage: python examples/live_stt_from_wav.py <16 kHz mono wav> [language]")
    asyncio.run(main(sys.argv[1], sys.argv[2] if len(sys.argv) > 2 else "ckb"))
