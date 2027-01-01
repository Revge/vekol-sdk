# Security

## Reporting a problem

Write to **info@vekol.krd** with what you found and how to reproduce it. Please do not open a
public issue for a security problem. We answer within three working days.

If an API key may have leaked, revoke it right away at https://vekol.krd/developer and make a
new one — do not wait for our answer.

## What the SDK does to protect the key

- The key is held in a private class field. It is not an enumerable property, and it is masked
  (`vk_live_…abcd`) in `toString()`, `toJSON()`, Node's `util.inspect` / `console.log`, and in
  every error message — including when a server or proxy echoes it back.
- It is only ever written into the `Authorization` header of requests to the configured base
  URL. It is never put in a URL, a query string or a WebSocket address.
- The base URL must be `https://` (plain `http://` is accepted for `localhost` / `127.0.0.1`
  only, for tests).
- Redirects are refused on every request (`redirect: 'error'`), so the header cannot be carried
  to another host.
- Result files (`dub.download`, `subtitles.downloadBurn`) are fetched only from the API's own host, or a host you named
  in `downloadHosts`; over https (plain http only when the base URL itself is a local test
  server); never with credentials in the link. The `Authorization` header goes to the API's
  own origin only.
- `maxCredits` puts a hard limit on what one call may cost; the server enforces it on the real
  price and charges nothing above it.
- In a browser the client refuses to be built with a key unless `dangerouslyAllowBrowser: true`
  is passed. For live speech-to-text in a browser, use a one-time token made by your server.
- Messages from the live speech-to-text server are parsed as data only: each must be a JSON
  object with a known `type` and fields of the right kinds, or it is dropped.
- Every call that spends credits carries an idempotency key, so an automatic retry can never
  be charged twice.
- Webhook signatures are checked with Web Crypto (`crypto.subtle.verify`, constant time), the
  time stamp is part of what is signed, and requests outside the tolerance are refused. The
  signing secret never appears in an error.
- No `eval`, no `Function`, no dependencies at run time.

## What stays your job

- Keep the key out of source control and client-side code. Give each key only the scopes it
  needs, and an IP allow-list where you can.
- Text that comes back from the API (transcripts, OCR, subtitles) was produced from your
  users' audio and images. Treat it as untrusted input wherever you use it next (HTML, SQL,
  prompts for a language model).
