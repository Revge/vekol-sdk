"""Subtitles for a video or audio file, with a Kurdish translation.

    python examples/subtitles_job.py talk.mp4
"""

import sys

from vekol import JobFailedError, Vekol

if len(sys.argv) < 2:
    sys.exit("usage: python examples/subtitles_job.py <video or audio file>")


def progress(sent: int, total: int) -> None:
    print(f"\ruploading {100 * sent // total}%", end="", flush=True)


with Vekol() as client:
    job = client.subtitles.create(sys.argv[1], language="auto", translate=["ckb"], on_progress=progress)
    print(f"\nstarted {job.id} - charged {job.credits_charged} credits")
    try:
        job = client.subtitles.wait(job.id, on_update=lambda j: print(f"\r{j.status} {j.progress}%   ", end="", flush=True))
    except JobFailedError as err:
        sys.exit(f"\nfailed (refunded): {err.message}")
    print()
    for track in job.tracks:
        if track.status != "ready":
            print(f"{track.language}: {track.status} {track.error or ''}")
            continue
        name = f"subtitles.{track.language}.srt"
        with open(name, "w", encoding="utf-8") as out:
            out.write(client.subtitles.track(job.id, track.language, format="srt"))
        print(f"saved {name} ({track.lines} lines)")
