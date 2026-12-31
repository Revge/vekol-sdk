# Changelog

## 0.2.2

- Dubbing estimates follow the current price: 250 credits per started minute (was 150), so the
  spend caps check the real cost before a dub starts.

## 0.2.1

- Tool descriptions and local estimates follow the current prices: translation 1 credit per 150
  characters, grammar and spelling 1 per 200 (at least 2 per request), subtitle translation 6 per
  minute.

## 0.2.0

- Paid calls carry an idempotency key and are repeated once under it after a server error,
  timeout or dropped connection; the repeat cannot be charged twice.
- A call that still fails that way, is still running on the server, or whose audio was lost
  after being charged, counts its estimate against the session budget and says so.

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
