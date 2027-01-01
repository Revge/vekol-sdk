<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/vekol-white.svg">
  <img src="assets/vekol-black.svg" alt="Vekol" width="300">
</picture>

</div>

# Vekol SDKs

Official client libraries for the [Vekol API](https://vekol.krd/developer/docs) — Kurdish
text-to-speech, speech-to-text, translation, spelling, grammar, OCR, subtitles and dubbing.

| Folder | Package | Install |
|---|---|---|
| `python/` | `vekol` (PyPI) | `pip install vekol` |
| `js/` | `vekol` (npm) | `npm install vekol` |
| `mcp/` | `vekol-mcp` (npm) | `npx -y vekol-mcp` — Vekol as tools inside AI assistants |

`docs/streaming-api.md` is the contract for streaming text-to-speech and live speech-to-text,
`docs/subtitles-burn.md` for videos with burned-in subtitles, and `docs/webhooks.md` for webhooks
(events, signature, retries).
Each folder builds and tests on its own; see its README. Security reports: info@vekol.krd.

## Author

Developed by **Darvan Shvan** at [Vekol](https://vekol.krd), a product of [Revge](https://www.revge.com).
