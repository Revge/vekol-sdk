# Burned-in subtitles (contract)

A video with one subtitle language drawn into the picture, made from a subtitle project.
Base URL `https://api.vekol.krd`, scope `subtitles`, auth and errors as for every `/v1` call.
Free: 0 credits.

## 1. Keep the video — `POST /v1/subtitles`

The multipart form of `POST /v1/subtitles` takes one more optional field:

| field | type | notes |
|---|---|---|
| `keepMedia` | `"true"` | keep the uploaded video for 72 hours so a burned-in video can be made from it |

Without it the upload is deleted as soon as the subtitles are made, and a burn is refused. The
project object (every call that returns it) has two more fields:

| field | type | notes |
|---|---|---|
| `mediaKept` | boolean | the video is still there |
| `mediaExpiresAt` | string \| null | ISO time the video is deleted |

## 2. Start — `POST /v1/subtitles/{id}/burn`

JSON body:

| field | type | notes |
|---|---|---|
| `language` | string, required | `original`, or the language code of any ready track (`ckb`, `kmr`, `bad`, `ar`, `en` …) |
| `size` | string | `small` \| `medium` (default) \| `large` |
| `look` | string | `outline` (default) \| `box` (text on a dark band) |
| `position` | string | `bottom` (default) \| `top` |
| `speakers` | boolean | lead each speaker's turn with their name |

Answer `202` with the burn object:

```json
{ "success": true, "data": { "status": "queued", "progress": 0, "url": null, "error": null } }
```

`status` is `none` (no burn was started) | `queued` | `running` | `done` | `failed`; `progress` is
0 – 100. Refusals: `400` when the project was not started with `keepMedia`, is not a video, or is
longer than 30 minutes; `429` while another burn of the organization is running.

Like every `/v1` POST it accepts an `Idempotency-Key`; the SDKs send one, so an automatic retry
cannot start a second burn.

## 3. Status — `GET /v1/subtitles/{id}/burn`

The same object. When `status` is `done`, `url` is an absolute, signed, short-lived link to the MP4
on the API host. Fetch it without the API key. Ask again for a fresh link when it has expired.

## In the SDKs

| | Python | JavaScript | MCP tool |
|---|---|---|---|
| keep the video | `subtitles.create(..., keep_media=True)` | `subtitles.create(file, { keepMedia: true })` | `vekol_subtitles_create` `keepMedia` |
| start | `subtitles.burn(id, language, size=, look=, position=, speakers=)` | `subtitles.burn(id, { language, size, look, position, speakers })` | `vekol_subtitles_burn` |
| status | `subtitles.get_burn(id)` | `subtitles.getBurn(id)` | `vekol_subtitles_burn_status` |
| wait | `subtitles.wait_burn(id)` | `subtitles.waitBurn(id)` | — |
| download | `subtitles.download_burn(id, path)` | `subtitles.downloadBurn(from)` / `downloadBurnStream(from)` | `vekol_subtitles_burn_download` |

The SDKs download the file only from the API's own host (or a host named in `download_hosts` /
`downloadHosts`), over https, and never send the API key to another host.

When the burn finishes or fails, a `subtitles.burn.completed` / `subtitles.burn.failed` webhook is
sent — see [webhooks.md](webhooks.md).
