"""Streaming text to speech, written to a file as it arrives.

    python examples/tts_stream_to_file.py   (needs VEKOL_API_KEY)
"""

from vekol import Vekol

TEXT = "سڵاو، ئەمە ڤەکۆڵە. ئەم دەنگە پارچە پارچە دەگات، هەر ڕستەیەک کە ئامادە بوو."

with Vekol() as client:
    # The short way:
    client.tts.stream(TEXT, voice="aryan", format="mp3").stream_to_file("stream.mp3")
    print("saved stream.mp3")

    # Or handle each piece yourself (play it, forward it…):
    with client.tts.stream(TEXT, voice="aryan", format="mp3") as stream:
        print(stream.content_type, "- credits charged:", stream.credits_charged)
        with open("stream2.mp3", "wb") as out:
            for chunk in stream:
                out.write(chunk)
        print(f"saved stream2.mp3 ({stream.bytes_received} bytes)")
