# Security

## Reporting a problem

Please email **info@vekol.krd** with the details and, if you can, a way to reproduce it. Do not
open a public issue for a security problem. We answer within a few working days and will tell you
when a fix is released.

If you believe an API key has leaked, revoke it at once at <https://vekol.krd/developer> and create
a new one.

## What the SDK does to protect your key

- The key is sent only in the `Authorization` header, only to `base_url`, only over https
  (plain http is accepted solely for `localhost` / `127.0.0.1`).
- It is never written to logs, `repr()`, exception messages or URLs. The client object cannot be
  pickled.
- TLS verification cannot be switched off. Redirects are never followed.
- Result files are fetched without the key, only from the API's own host unless you allow another.
- For browsers, use `client.stt.create_stream_token()` on your server; never ship the key.
- Webhook signatures are compared in constant time (`hmac.compare_digest`), the time stamp is part
  of what is signed, and requests outside the tolerance are refused. The signing secret never
  appears in an error.

## Supported versions

The latest released version receives security fixes.
