"""Speech to text from a file: python examples/stt_file.py recording.mp3 [ckb|ar|en]"""

import sys

from vekol import Vekol

if len(sys.argv) < 2:
    sys.exit("usage: python examples/stt_file.py <audio file> [language]")

with Vekol() as client:
    result = client.stt.transcribe(sys.argv[1], language=sys.argv[2] if len(sys.argv) > 2 else "ckb")
    print(result.text)
    print(f"credits charged: {result.credits_charged}, balance: {result.credits_balance}")
