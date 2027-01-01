"""Result types returned by the Vekol SDK."""

from __future__ import annotations

import os
from dataclasses import dataclass, field
from typing import Any, Dict, List, Mapping, Optional, Union

__all__ = [
    "TTSResult",
    "Voice",
    "Transcription",
    "TextResult",
    "StreamToken",
    "SubtitleTrackInfo",
    "SubtitleJob",
    "Cue",
    "Speaker",
    "SubtitleTrack",
    "SubtitleBurn",
    "DubJob",
    "DubLine",
    "DubLines",
    "ReadyEvent",
    "PartialEvent",
    "FinalEvent",
    "CreditsEvent",
    "ErrorEvent",
    "ClosedEvent",
    "STTStreamEvent",
    "WebhookEvent",
]

PathLike = Union[str, "os.PathLike[str]"]


def _s(v: Any, default: str = "") -> str:
    return v if isinstance(v, str) else default


def _opt_s(v: Any) -> Optional[str]:
    return v if isinstance(v, str) else None


def _i(v: Any, default: int = 0) -> int:
    if isinstance(v, bool):
        return default
    if isinstance(v, (int, float)):
        try:
            return int(v)
        except (ValueError, OverflowError):
            return default
    return default


def _f(v: Any, default: float = 0.0) -> float:
    if isinstance(v, bool) or not isinstance(v, (int, float)):
        return default
    return float(v)


def _obj(v: Any) -> Dict[str, Any]:
    return dict(v) if isinstance(v, Mapping) else {}


def _list(v: Any) -> List[Any]:
    return list(v) if isinstance(v, list) else []


# --------------------------------------------------------------------- speech


@dataclass
class TTSResult:
    """Synthesized speech. ``bytes(result)`` is the audio."""

    audio: bytes = field(repr=False)
    content_type: str = "audio/wav"
    #: Synthesis time reported by the server (``X-Duration-Ms``).
    duration_ms: Optional[int] = None
    credits_charged: Optional[int] = None
    credits_balance: Optional[int] = None
    #: True when the server answered from a stored result (same ``Idempotency-Key``): nothing new was charged.
    replayed: bool = False

    def __bytes__(self) -> bytes:
        return self.audio

    def __len__(self) -> int:
        return len(self.audio)

    def save(self, path: PathLike) -> str:
        """Write the audio to ``path`` (a path YOU choose) and return it."""
        target = os.fspath(path)
        with open(target, "wb") as fh:
            fh.write(self.audio)
        return target


@dataclass
class Voice:
    """A custom voice of your organization. Use ``str(voice.id)`` as ``voice`` in TTS."""

    id: int
    name: str
    type: str
    credits_charged: Optional[int] = None
    credits_balance: Optional[int] = None
    #: True when the server answered from a stored result (same ``Idempotency-Key``): nothing new was charged.
    replayed: bool = False
    raw: Dict[str, Any] = field(default_factory=dict, repr=False)


@dataclass
class Transcription:
    text: str
    duration_ms: Optional[int] = None
    credits_charged: Optional[int] = None
    credits_balance: Optional[int] = None
    #: True when the server answered from a stored result (same ``Idempotency-Key``): nothing new was charged.
    replayed: bool = False

    def __str__(self) -> str:
        return self.text


@dataclass
class TextResult:
    """The answer of translate / spell / grammar / OCR. ``str(result)`` is the text."""

    result: str
    credits_charged: Optional[int] = None
    credits_balance: Optional[int] = None
    #: True when the server answered from a stored result (same ``Idempotency-Key``): nothing new was charged.
    replayed: bool = False

    def __str__(self) -> str:
        return self.result


@dataclass
class StreamToken:
    """A one-time, 60-second token for a browser's live speech-to-text connection."""

    token: str = field(repr=False)
    expires_in: int = 60
    url: str = ""


# ------------------------------------------------------------------ subtitles


@dataclass
class SubtitleTrackInfo:
    language: str
    kind: str
    status: str
    lines: int = 0
    error: Optional[str] = None


@dataclass
class SubtitleJob:
    id: str
    status: str
    stage: str = ""
    progress: int = 0
    language: str = ""
    name: str = ""
    kind: str = ""
    duration_seconds: float = 0
    credits: int = 0
    speakers: bool = False
    error: Optional[str] = None
    created_at: Optional[str] = None
    finished_at: Optional[str] = None
    #: True while the uploaded video is kept (the project was started with ``keep_media=True``).
    media_kept: bool = False
    #: When the kept video is deleted (72 hours after the upload).
    media_expires_at: Optional[str] = None
    tracks: List[SubtitleTrackInfo] = field(default_factory=list)
    credits_charged: Optional[int] = None
    credits_balance: Optional[int] = None
    #: True when the server answered from a stored result (same ``Idempotency-Key``): nothing new was charged.
    replayed: bool = False
    raw: Dict[str, Any] = field(default_factory=dict, repr=False)

    @classmethod
    def _from(
        cls, data: Any, charged: Optional[int] = None, balance: Optional[int] = None, replayed: bool = False
    ) -> "SubtitleJob":
        d = _obj(data)
        tracks = []
        for t in _list(d.get("tracks")):
            t = _obj(t)
            tracks.append(
                SubtitleTrackInfo(
                    language=_s(t.get("language")),
                    kind=_s(t.get("kind")),
                    status=_s(t.get("status")),
                    lines=_i(t.get("lines")),
                    error=_opt_s(t.get("error")),
                )
            )
        return cls(
            id=_s(d.get("id")),
            status=_s(d.get("status")),
            stage=_s(d.get("stage")),
            progress=_i(d.get("progress")),
            language=_s(d.get("language")),
            name=_s(d.get("name")),
            kind=_s(d.get("kind")),
            duration_seconds=_f(d.get("durationSeconds")),
            credits=_i(d.get("credits")),
            speakers=d.get("speakers") is True,
            error=_opt_s(d.get("error")),
            created_at=_opt_s(d.get("createdAt")),
            finished_at=_opt_s(d.get("finishedAt")),
            media_kept=d.get("mediaKept") is True,
            media_expires_at=_opt_s(d.get("mediaExpiresAt")),
            tracks=tracks,
            credits_charged=charged,
            credits_balance=balance,
            replayed=replayed,
            raw=d,
        )


@dataclass
class Cue:
    start: float
    end: float
    text: str
    #: 1 = the first person to speak; only when speakers were detected.
    speaker: Optional[int] = None


@dataclass
class Speaker:
    id: int
    name: str


@dataclass
class SubtitleTrack:
    language: str
    kind: str
    speakers: List[Speaker] = field(default_factory=list)
    cues: List[Cue] = field(default_factory=list)

    @classmethod
    def _from(cls, data: Any) -> "SubtitleTrack":
        d = _obj(data)
        cues = []
        for c in _list(d.get("cues")):
            c = _obj(c)
            sp = c.get("speaker")
            cues.append(
                Cue(
                    start=_f(c.get("start")),
                    end=_f(c.get("end")),
                    text=_s(c.get("text")),
                    speaker=_i(sp) if isinstance(sp, (int, float)) and not isinstance(sp, bool) else None,
                )
            )
        speakers = [
            Speaker(id=_i(_obj(s).get("id")), name=_s(_obj(s).get("name"))) for s in _list(d.get("speakers"))
        ]
        return cls(language=_s(d.get("language")), kind=_s(d.get("kind")), speakers=speakers, cues=cues)


@dataclass
class SubtitleBurn:
    """The burned-in video of a subtitle project (at most one at a time)."""

    #: ``none`` (no burn was started) | ``queued`` | ``running`` | ``done`` | ``failed``.
    status: str
    progress: int = 0
    #: Signed, short-lived link of the MP4, once ``status`` is ``done``. Hidden from ``repr`` (it is a credential).
    url: Optional[str] = field(default=None, repr=False)
    error: Optional[str] = None
    #: The track that was drawn — only present on webhook events.
    language: Optional[str] = None
    #: True when the server answered from a stored result (same ``Idempotency-Key``).
    replayed: bool = False
    raw: Dict[str, Any] = field(default_factory=dict, repr=False)

    @classmethod
    def _from(cls, data: Any, replayed: bool = False) -> "SubtitleBurn":
        d = _obj(data)
        return cls(
            status=_s(d.get("status")),
            progress=_i(d.get("progress")),
            url=_opt_s(d.get("url")),
            error=_opt_s(d.get("error")),
            language=_opt_s(d.get("language")),
            replayed=replayed,
            raw=d,
        )


# -------------------------------------------------------------------- dubbing


@dataclass
class DubJob:
    id: str
    status: str
    stage: str = ""
    progress: int = 0
    source_language: str = ""
    target_language: str = ""
    voice: str = ""
    name: str = ""
    kind: str = ""
    duration_seconds: float = 0
    credits: int = 0
    speakers: int = 0
    lines: int = 0
    editable: bool = False
    error: Optional[str] = None
    created_at: Optional[str] = None
    finished_at: Optional[str] = None
    expires_at: Optional[str] = None
    #: Signed, short-lived link of the result. Hidden from ``repr`` (it is a credential).
    file_url: Optional[str] = field(default=None, repr=False)
    credits_charged: Optional[int] = None
    credits_balance: Optional[int] = None
    #: True when the server answered from a stored result (same ``Idempotency-Key``): nothing new was charged.
    replayed: bool = False
    raw: Dict[str, Any] = field(default_factory=dict, repr=False)

    @classmethod
    def _from(
        cls, data: Any, charged: Optional[int] = None, balance: Optional[int] = None, replayed: bool = False
    ) -> "DubJob":
        d = _obj(data)
        return cls(
            id=_s(d.get("id")),
            status=_s(d.get("status")),
            stage=_s(d.get("stage")),
            progress=_i(d.get("progress")),
            source_language=_s(d.get("sourceLanguage")),
            target_language=_s(d.get("targetLanguage")),
            voice=_s(d.get("voice")),
            name=_s(d.get("name")),
            kind=_s(d.get("kind")),
            duration_seconds=_f(d.get("durationSeconds")),
            credits=_i(d.get("credits")),
            speakers=_i(d.get("speakers")),
            lines=_i(d.get("lines")),
            editable=d.get("editable") is True,
            error=_opt_s(d.get("error")),
            created_at=_opt_s(d.get("createdAt")),
            finished_at=_opt_s(d.get("finishedAt")),
            expires_at=_opt_s(d.get("expiresAt")),
            file_url=_opt_s(d.get("fileUrl")),
            credits_charged=charged,
            credits_balance=balance,
            replayed=replayed,
            raw=d,
        )


@dataclass
class DubLine:
    id: int
    start: float
    end: float
    speaker: str
    #: What was said in the original.
    source: str
    #: What the dub says.
    text: str


@dataclass
class DubLines:
    editable: bool
    revisions_left: int
    lines: List[DubLine] = field(default_factory=list)

    @classmethod
    def _from(cls, data: Any) -> "DubLines":
        d = _obj(data)
        lines = []
        for ln in _list(d.get("lines")):
            ln = _obj(ln)
            lines.append(
                DubLine(
                    id=_i(ln.get("id")),
                    start=_f(ln.get("start")),
                    end=_f(ln.get("end")),
                    speaker=str(ln.get("speaker", "")),
                    source=_s(ln.get("source")),
                    text=_s(ln.get("text")),
                )
            )
        return cls(editable=d.get("editable") is True, revisions_left=_i(d.get("revisionsLeft")), lines=lines)


# ------------------------------------------------------- live speech-to-text


@dataclass
class ReadyEvent:
    session_id: str
    sample_rate: int
    language: str
    max_seconds: int
    type: str = "ready"


@dataclass
class PartialEvent:
    """The phrase so far — replaces the previous partial of the same ``utterance``."""

    utterance: int
    text: str
    type: str = "partial"


@dataclass
class FinalEvent:
    """The finished phrase; ``start``/``end`` in seconds since the session began."""

    utterance: int
    text: str
    start: float
    end: float
    type: str = "final"


@dataclass
class CreditsEvent:
    #: Credits charged in this session so far (a running total).
    charged: int
    balance: int
    type: str = "credits"


@dataclass
class ErrorEvent:
    code: str
    message: str
    type: str = "error"

    @property
    def fatal(self) -> bool:
        """False only for ``transcription_failed`` (one phrase lost, the session goes on)."""
        return self.code != "transcription_failed"


@dataclass
class ClosedEvent:
    seconds: float
    credits: int
    type: str = "closed"


STTStreamEvent = Union[ReadyEvent, PartialEvent, FinalEvent, CreditsEvent, ErrorEvent, ClosedEvent]


# ------------------------------------------------------------------- webhooks


@dataclass
class WebhookEvent:
    """An event Vekol POSTed to your webhook address (returned by ``verify_webhook``).

    ``type`` is one of ``webhook.test``, ``subtitles.completed``, ``subtitles.failed``,
    ``subtitles.translation.completed``, ``subtitles.translation.failed``,
    ``subtitles.burn.completed``, ``subtitles.burn.failed``, ``dub.completed``,
    ``dub.failed`` (or a newer one this SDK version does not know yet). ``data`` is the job
    exactly as its GET call returns it; the properties below give it typed.
    """

    #: ``evt_…`` — the same for every delivery attempt of this event.
    id: str
    type: str
    #: ISO 8601.
    created_at: str
    data: Dict[str, Any] = field(default_factory=dict, repr=False)

    @property
    def subtitle_job(self) -> Optional[SubtitleJob]:
        """The subtitle project, for every ``subtitles.*`` event."""
        return SubtitleJob._from(self.data) if self.type.startswith("subtitles.") else None

    @property
    def dub_job(self) -> Optional[DubJob]:
        """The dub, for ``dub.*`` events."""
        return DubJob._from(self.data) if self.type.startswith("dub.") else None

    @property
    def translation(self) -> Optional[str]:
        """The language of the translation, for ``subtitles.translation.*`` events."""
        return _opt_s(self.data.get("translation")) if self.type.startswith("subtitles.translation.") else None

    @property
    def burn(self) -> Optional[SubtitleBurn]:
        """The burned-in video (with its ``language``), for ``subtitles.burn.*`` events."""
        if not self.type.startswith("subtitles.burn.") or not isinstance(self.data.get("burn"), Mapping):
            return None
        return SubtitleBurn._from(self.data["burn"])
