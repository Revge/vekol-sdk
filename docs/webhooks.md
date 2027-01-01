# Vekol webhooks (contract)

An organization saves ONE https address on the developer page (https://vekol.krd/developer — not
through the API, and not with an API key). Vekol POSTs a JSON event to it when a job started
through the API finishes or fails.

## The request

```
POST <your address>
Content-Type: application/json
X-Vekol-Event: subtitles.completed
X-Vekol-Delivery: <id — the same on every retry of this event>
X-Vekol-Signature: t=1800000000,v1=5f2c…(hex)

{"id":"evt_…","type":"subtitles.completed","createdAt":"2027-01-15T08:00:00.000Z","data":{…}}
```

| `type` | `data` |
|---|---|
| `webhook.test` | a test event, sent from the developer page |
| `subtitles.completed`, `subtitles.failed` | the project, exactly as `GET /v1/subtitles/{id}` returns it |
| `subtitles.translation.completed`, `subtitles.translation.failed` | the project, plus `translation: "<language>"` |
| `subtitles.burn.completed`, `subtitles.burn.failed` | the project, plus `burn: { status, progress, url, error, language }` |
| `dub.completed`, `dub.failed` | the dub, exactly as `GET /v1/dub/{id}` returns it |

New event types may be added: ignore the ones you do not handle.

## The signature

`X-Vekol-Signature: t=<unix seconds>,v1=<hex>` where

```
v1 = HMAC-SHA256( key = the signing secret, message = "<t>" + "." + <raw request body> )
```

The signing secret is the string starting `whsec_` shown on the developer page; the WHOLE string,
as UTF-8 bytes, is the key. The message is built from the raw body bytes as they arrived — not
from a parsed and re-printed object.

To verify: compute the HMAC, compare it with `v1` in constant time, and refuse the request when
`t` is more than a few minutes (the SDKs: 300 seconds) from your clock, so a recorded request
cannot be played back later.

## Answering and retries

Answer with any 2xx within 10 seconds. Anything else — another status, a timeout, no connection —
is tried again after 30 seconds, then 5 minutes, then 30 minutes (four attempts in all), with the
same `X-Vekol-Delivery` and the same event `id`.

- **De-duplicate on `X-Vekol-Delivery`**: the same event can arrive more than once.
- Answer first, work afterwards: put slow work (downloading a video) on a queue.
- **Keep a slow poll as a fallback**: after the last attempt an event is not sent again.
- The links inside `data` (`fileUrl`, `burn.url`) are signed and short-lived; ask the job's GET
  call again for a fresh one.

## In the SDKs

No client and no API key are needed.

```python
from vekol import verify_webhook, WebhookVerificationError

event = verify_webhook(raw_body, headers.get("X-Vekol-Signature"), secret)   # tolerance=300
event.type, event.id, event.created_at, event.data
event.subtitle_job, event.translation, event.burn, event.dub_job             # typed views
```

```ts
import { verifyWebhook, WebhookVerificationError } from 'vekol';

const event = await verifyWebhook(rawBody, request.headers.get('x-vekol-signature'), secret); // { toleranceSeconds: 300 }
if (event.type === 'dub.completed') event.data.fileUrl;
```

Both raise / throw `WebhookVerificationError` for a missing, malformed or wrong signature, a time
stamp outside the tolerance, and a body that is not an event. The MCP server has nothing for
webhooks: an assistant polls the status tools.
