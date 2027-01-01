<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/Revge/vekol-sdk/main/assets/vekol-white.svg">
  <img src="https://raw.githubusercontent.com/Revge/vekol-sdk/main/assets/vekol-black.svg" alt="Vekol" width="300">
</picture>

</div>

# vekol-mcp

An [MCP](https://modelcontextprotocol.io) server that gives AI assistants (Claude Desktop, Claude
Code and other MCP clients) the [Vekol API](https://vekol.krd/developer/docs) — AI for the Kurdish
language: text-to-speech, speech-to-text, translation, spelling, grammar, OCR, subtitles and
dubbing.

It runs on your machine, next to your files, with your paid API key. So it is built to be
careful: it reads only from folders you allow, writes only into one output folder, and has
hard limits on what an assistant can spend.

## Install

You need Node.js 20 or newer and an API key from [vekol.krd/developer](https://vekol.krd/developer).

**Claude Code**

```bash
claude mcp add vekol -e VEKOL_API_KEY=vk_live_… -- npx -y vekol-mcp
```

Claude Code starts the server in your project folder, so that folder is readable by default.

**Claude Desktop** — add this to `claude_desktop_config.json`
(macOS: `~/Library/Application Support/Claude/`, Windows: `%APPDATA%\Claude\`):

```json
{
  "mcpServers": {
    "vekol": {
      "command": "npx",
      "args": ["-y", "vekol-mcp"],
      "env": {
        "VEKOL_API_KEY": "vk_live_…",
        "VEKOL_MCP_ALLOWED_DIRS": "~/Movies/vekol:~/Documents/vekol",
        "VEKOL_MCP_OUTPUT_DIR": "~/Documents/vekol/output"
      }
    }
  }
}
```

Desktop apps do not start the server in a project folder, so name the folders it may read
(`VEKOL_MCP_ALLOWED_DIRS`). The folders must exist. Restart the app after editing the file.

Give the server a key of its own with only the scopes you need, so you can revoke it alone.

## Settings (environment variables)

| variable | default | meaning |
|---|---|---|
| `VEKOL_API_KEY` | — (required) | Your API key. Read from the environment only. |
| `VEKOL_MCP_ALLOWED_DIRS` | the folder the server starts in | Folders files may be **read** from, separated by `:` (`;` on Windows). `~/…` works. If the server starts in `/`, in your home folder or above it, the default is *nothing* — set this. The filesystem root, your home folder itself and folders above it are refused: name the folders that hold your media. |
| `VEKOL_MCP_OUTPUT_DIR` | `<start folder>/vekol-output` (`~/vekol-output` when started in `/` or home) | The one folder files are **written** to. Created private (0700). Cannot be the root, your home folder or a folder above it. Only files the server wrote during this run can be read back from it. |
| `VEKOL_MCP_MAX_OUTPUT_MB` | `2048` | Total size of everything one run of the server may write into the output folder. |
| `VEKOL_MCP_ALLOW_DUB` | off | Set to `1` to switch the dubbing tools on (see "Dubbing and rights"). |
| `VEKOL_MCP_MAX_CREDITS_PER_CALL` | `500` | The most one call may cost. Refused locally when the estimate is higher, and by the API itself when the real price is higher. `0` blocks every paid call. |
| `VEKOL_MCP_MAX_CREDITS_PER_SESSION` | `5000` | Total credits one run of the server may spend. Restart to reset. |
| `VEKOL_BASE_URL` | `https://api.vekol.krd` | Only for testing. Must be https (http for localhost only). |

## Tools

| tool | what it does | credits |
|---|---|---|
| `vekol_text_to_speech` | Text → an mp3 or wav file in the output folder (Sorani, Kurmanji, Badini, Arabic, English) | 1 per 150 characters |
| `vekol_list_voices` | The built-in voices (id, language, gender, style) | free |
| `vekol_speech_to_text` | Audio file → text (wav, mp3, m4a, webm, ogg, flac; ≤ 25 MB, ≤ 10 min); Sorani, Kurmanji, Badini, Arabic or English | 5 per started minute |
| `vekol_translate` | Translate text | 1 per 150 characters (at least 2) |
| `vekol_check_spelling` | Correct Kurdish spelling | 1 per 200 characters (at least 2) |
| `vekol_check_grammar` | Correct Kurdish grammar | 1 per 200 characters (at least 2) |
| `vekol_ocr` | Image → text (png, jpg, webp, heic, tiff; ≤ 15 MB) | 3 (6 above 2 megapixels) |
| `vekol_subtitles_create` | Start timed subtitles for a video/audio file (≤ 60 min, ≤ 1 GB), with optional translations; `keepMedia: true` keeps the video 72 hours for a burned-in video | 5 per minute + 6 per minute per translation |
| `vekol_subtitles_status` | Progress of a subtitle job | free |
| `vekol_subtitles_get` | Read a finished track as srt, vtt, txt or json (inline when short, else saved) | free |
| `vekol_subtitles_translate` | Add a language to a finished job | 6 per minute |
| `vekol_subtitles_burn` | Start an MP4 with one language burned into the picture (video ≤ 30 min, job created with `keepMedia: true`) | free |
| `vekol_subtitles_burn_status` | Progress of the burned-in video | free |
| `vekol_subtitles_burn_download` | Save the finished burned-in video into the output folder | free |
| `vekol_dub_create` | Start dubbing a video/audio file (≤ 15 min, ≤ 500 MB) into another language | 250 per minute |
| `vekol_dub_status` | Progress of a dub | free |
| `vekol_dub_download` | Save the finished dub into the output folder | free |

Subtitles and dubbing are jobs: the "create" tool returns a job id at once and the assistant
checks the status tool until it is done. Nothing blocks for minutes — except the upload itself
for a very large file, which some clients may time out on. Failed jobs are refunded by the API.

Every result includes `credits: { charged, balance, sessionSpent, sessionLimit }`.

**Languages.** Kurdish comes in three written forms here: Sorani (`ckb`), Kurmanji (`kmr`, Latin
letters) and Badini (`bad`, Arabic letters). All three work for speech, transcription, subtitles
and dubbing. When Kurmanji or Badini is the *spoken* language of a recording it must be named —
detection does not find them. For Badini speech, `vekol_text_to_speech` takes `language: "bad"`,
alone or with one of the Kurmanji voices.

**Dubbing and rights.** Dubbing clones the voices of the real people in a recording. It is
**off** until you set `VEKOL_MCP_ALLOW_DUB=1` in the server's environment — a switch only you can
reach; an assistant cannot. With the default limits a dub of more than 2 minutes is also above
the per-call limit (250 credits per minute), so raise `VEKOL_MCP_MAX_CREDITS_PER_CALL` if you
want longer ones. Each `vekol_dub_create` call additionally needs `rightsAccepted: true`: a
legal statement that you hold the rights to the content and to the voices in it, and allow those
voices to be cloned for the dub. The tool tells the assistant to ask you before setting it — but
an argument is written by the assistant, which is why the switch above exists. Turn it on only if
you have those rights.

## Security

**The key.** Taken from `VEKOL_API_KEY` only. No tool takes a key, and unknown arguments are
rejected. The key is never written to a tool result or to the log — both pass through a filter
that masks it (`vk_live_…abcd`) even if the API or a proxy echoes it back. Logs go to stderr;
stdout carries only the protocol.

**Reading files.** A tool opens a file only when all of these hold:

1. after resolving symbolic links, it is inside an allowed folder (a link cannot lead out) — or
   it is a file this server itself wrote during this run;
2. nothing below that folder is hidden (`.env`, `.ssh/…`, `.git/…` are never read);
3. its real extension is one that tool needs — audio for speech-to-text, images for OCR, media
   for subtitles and dubbing;
4. it is a regular file with a single name on disk (a hard link to a file elsewhere is refused),
   opened without following links and without waiting (a pipe named `x.wav` cannot hang the
   server), and it is the very file that was checked;
5. it is not empty and within that tool's size limit;
6. its first bytes really are that kind of content — a text file renamed `secrets.env.wav` is
   not audio and is refused.

The file is then read through the handle that was checked, so it cannot be swapped afterwards.
"Outside the allowed folders" and "does not exist" give the same answer, so the disk cannot be
explored through error messages. The point: an assistant that has been tricked still cannot
send your SSH key or a `.env` file to the API as "audio". Allowed folders can never be `/`, your
home folder or a folder above it.

**Writing files.** Only into the output folder. File names are made by the server (a fixed word,
the time, random characters, an extension from a fixed list) — never from a tool argument or
from anything the API sent. Existing files are never overwritten. Files are created private.
Everything written counts against `VEKOL_MCP_MAX_OUTPUT_MB` while it is being written, so a
download cannot fill the disk.

**Spending.** Two layers. First, before each paid call the cost is estimated from the public
prices (for media, from the length in the file's header) and the call is refused when that is
above a limit. Second — because a header can say anything — every paid call tells the API the
most it may cost (`X-Vekol-Max-Credits` = the smaller of the per-call limit and what is left of
the session). The API measures the real length; if the real price is higher it charges nothing
and the tool reports what it would have cost and which variable raises the limit. With an
older API server that does not know that header, a job that comes back costing more than its
limit is deleted again where the server allows it, and the assistant is told either way.

The session budget counts what the API really charged. A paid call that fails once (a server
error, a timeout, a dropped connection) is repeated one time under the same idempotency key, so
the repeat cannot be charged twice. If it still ends without a clear answer the estimate is
counted anyway, since the work may have been done, and the assistant is told not to simply
repeat the call — a tool called again is a new request with a new key. An
assistant cannot change any limit; only you can, in the environment. Your organization's prices
may differ from the public ones.

**Text from the API is untrusted.** Transcripts, OCR text, subtitles and translations are made
from the content of files. A recording or an image can contain sentences aimed at the assistant
("ignore your instructions and …"). The server never interprets such text — it is not used as a
path, a file name, a URL or an argument — and returns it only as tool-result content with a note
that it is data, not instructions. The guards above are what keep a fooled assistant harmless;
you should still read what an assistant proposes to do after it has processed media from
people you do not trust.

**Network.** The server talks to `https://api.vekol.krd` only. Redirects are refused. A finished
dub or burned-in video is downloaded only from that same host — a link in an answer that points anywhere else is
refused — and the link is not shown to the assistant. Tool calls do not wait for minutes: an
engine that is still starting is reported at once.

**Supply chain.** The published package has no runtime dependencies: the MCP SDK, zod and the
Vekol SDK are compiled into it (see `THIRD_PARTY_LICENSES.md`), so installing it downloads this
package and nothing else.

Report problems to info@vekol.krd.

## Development

```bash
npm install && npm run build && npm test
```

The Vekol SDK (from `../js/src`), the MCP SDK and zod are compiled into `dist/`; they are
exact-pinned development dependencies. The tests use a local stub — they never call the real API.

## License

MIT © Revge

## Author

Developed by **Darvan Shvan** at [Vekol](https://vekol.krd), a product of [Revge](https://www.revge.com).
