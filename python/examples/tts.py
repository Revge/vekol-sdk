"""Text to speech: python examples/tts.py   (needs VEKOL_API_KEY)"""

from vekol import Vekol

with Vekol() as client:
    speech = client.tts.create("سڵاو، ئەمە ڤەکۆڵە.", voice="aryan")
    path = speech.save("hello.wav")
    print(f"saved {path} ({len(speech)} bytes, {speech.content_type})")
    print(f"credits charged: {speech.credits_charged}, balance: {speech.credits_balance}")
