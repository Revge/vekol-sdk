"""Dub a video or audio file into another language.

    python examples/dub_job.py clip.mp4 ckb

By passing rights_accepted=True you confirm that you hold the rights to the content
and to the voices in it.
"""

import os
import sys

from vekol import JobFailedError, Vekol

if len(sys.argv) < 3:
    sys.exit("usage: python examples/dub_job.py <video or audio file> <target language>")

source, target = sys.argv[1], sys.argv[2]

with Vekol() as client:
    job = client.dub.create(source, target=target, voice="actor", rights_accepted=True)
    print(f"started {job.id} - charged {job.credits_charged} credits")
    try:
        job = client.dub.wait(job.id, on_update=lambda j: print(f"\r{j.stage} {j.progress}%   ", end="", flush=True))
    except JobFailedError as err:
        sys.exit(f"\nfailed (refunded): {err.message}")
    base, ext = os.path.splitext(source)
    saved = client.dub.download(job, f"{base}.{target}{ext or '.mp4'}")
    print(f"\nsaved {saved} ({job.speakers} speakers, {job.lines} lines)")

    for line in client.dub.lines(job.id).lines[:5]:
        print(f"[{line.start:6.2f}] {line.speaker}: {line.source}  →  {line.text}")
