# Changelog

## 0.1.0

First release: 14 tools (text-to-speech, voices, speech-to-text, translate, spelling, grammar,
OCR, subtitles, dubbing) over stdio.

- Files are read only from allowed folders (never `/`, the home folder or above it), by
  extension and by content, never through links, hard links or pipes; written only into one
  output folder under a size budget.
- Spending limits per call and per session, enforced locally on an estimate and by the API on
  the real price (`X-Vekol-Max-Credits`).
- Dubbing is off until the user sets `VEKOL_MCP_ALLOW_DUB=1`.
- No runtime dependencies: everything is compiled into the package.
