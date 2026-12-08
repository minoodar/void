# Void Intelligence — API contract (Phase 1)

Base URL: the `void-intelligence` Worker
(`https://void-intelligence.<account-subdomain>.workers.dev`; the exact host is
confirmed at deploy time and lives in the frontend's `INTELLIGENCE_BASE`).

Only three routes exist. Unknown paths answer `404 not_found`; a request carrying an
unlisted `Origin` answers `403 forbidden_origin` **before** routing, so a stranger
never learns which routes exist.

All responses are `application/json`, `Cache-Control: no-store`,
`X-Content-Type-Options: nosniff`, `Vary: Origin`.

## Contents

- [Origins](#origins)
- [POST /v1/session](#post-v1session)
- [POST /v1/complete](#post-v1complete)
- [GET /health](#get-health)
- [Errors](#errors)
- [Limits](#limits)
- [Invariants](#invariants)

## Origins

Exact strings, comma-separated in `ALLOWED_ORIGINS`. A request with **no** `Origin`
header (curl, a health probe, a server-to-server call) is admitted without CORS
headers; a present-but-unlisted one is refused. This mirrors the letters Worker.

## POST /v1/session

Exchanges a Turnstile token for a short-lived session token. No quota is spent here
and nothing is written: the endpoint costs one outbound HTTPS call only.

```http
POST /v1/session
Content-Type: application/json
Origin: https://minoodar.github.io

{ "token": "<turnstile-widget-token>" }
```

`token` is a string of 10–2048 characters matching `[A-Za-z0-9._-]`. Anything else is
refused locally, without calling Siteverify.

**Human verification is a server-side setting.** `TURNSTILE_ENABLED` decides it, and the
Worker is the only place that reads it — a body field, a header, or a query string cannot
change it either way.

- `TURNSTILE_ENABLED` unset, `0`, `off`, or unrecognised (the state this release ships in):
  the request body is not consulted for a token at all, Siteverify is never called, and a
  session is minted. A `token` left in the body by a page that has not caught up is ignored
  rather than refused, so a Pages release and a Worker release minutes apart cannot strand
  a visitor on either side of the flip.
- `TURNSTILE_ENABLED` = `1` / `true` / `on` / `yes`: everything above applies exactly as it
  did before — missing, malformed, oversized, foreign-hostname and refused tokens yield
  `400 challenge_failed` and no session.

What does **not** depend on the setting: the origin allowlist, `CF-Connecting-IP` being
required, the HMAC-signed and expiring session token, every payload and content limit, the
per-visitor hourly and daily ceilings, the global call and neuron ceilings, and provider
error handling. `/v1/session` spends no quota in either mode.

A client that does not know which mode it is in can ask by posting `{}`: `200` means no
check is required (and hands back the session), `400 challenge_failed` means it is. That is
how `void-intelligence.js` decides whether to load the widget at all.

**200**

```json
{ "ok": true, "token": "vi1.<b64url(ident)>.<exp unix s>.<hex hmac>", "expires_at": 1770000000, "ttl_seconds": 900 }
```

The token is stateless: `HMAC-SHA-256(SESSION_SIGNING_KEY, "vi1|" + identHash + "|" + exp)`.
The server stores nothing, so a token cannot be revoked before it expires; keep the TTL short.
The identity part is `HMAC-SHA-256(IDENTITY_SALT, "intelligence:v1|" + ip)` — a raw IP is
never embedded, stored, logged, or sent to Siteverify (`remoteip` is deliberately omitted).

Re-issue the token when `session.expires_at` is within a couple of minutes, or when a
call returns `token_expired`.

## POST /v1/complete

```http
POST /v1/complete
Content-Type: application/json
Authorization: Bearer <session token>
Origin: https://minoodar.github.io

{
  "messages": [
    { "role": "user", "content": "پیشنهاد موسیقی آرام برای شب" },
    { "role": "assistant", "content": "…" },
    { "role": "user", "content": "More like that, but with lyrics." }
  ],
  "max_tokens": 320,
  "lang": "fa"
}
```

`messages` — 1–8 items, each an object with **only** `role` and `content`.
`role` is `user` or `assistant`; `system`, `tool`, `function` and unknown roles are
refused, and so is any extra key (`name`, `function_call`, …). The last item must be
`user`. A leading `assistant` item is dropped before the model sees it.

`content` — a non-empty string, ≤ 2000 characters per message and ≤ 8000 in total.
Text is NFC-normalised, CRLF folded to LF, and refused if it contains C0 (other than
tab/newline) or C1 control characters or the bidi embedding/override/isolate set
U+202A–U+202E / U+2066–U+2069. ZWNJ and ZWJ are preserved: Persian orthography needs
them.

`max_tokens` — optional, and can only **lower** the configured ceiling.
`lang` — optional, `fa` | `en` | `auto`. Advisory only; the answer language follows
the visitor's own text.

**200**

```json
{
  "ok": true,
  "reply": "…",
  "truncated": false,
  "recommendations": [ { "id": "gf-001", "title": "Nights of the Ring", "artist": "A. Rahimi" } ],
  "catalog_available": true,
  "usage": { "input_tokens": 1200, "output_tokens": 220, "neurons_estimated": 21 },
  "accounting": "ok",
  "session": { "expires_at": 1770000000 }
}
```

`recommendations` is the only field with catalogue authority. The model is instructed
to close its answer with a `void-catalog` block listing Golden Folder ids; the server
parses that block, **drops every id that is not in the live catalogue it fetched
itself**, strips the block from `reply`, and returns at most 6 entries. A client must
never invent, accept, or forward a track id that did not come from this array.

`usage.input_tokens` / `output_tokens` are `null` when the provider does not report
them; `neurons_estimated` is always present and is a ceiling-oriented estimate.
`accounting: "partial"` means the answer was produced but the spend could not be
recorded — treat it as a warning to log, not an error to show.

A visitor reservation is charged **before** inference and refunded to the visitor
windows if the provider fails; the global call count is not refunded, because the
provider really was reached.

## GET /health

```json
{ "ok": true, "service": "void-intelligence", "version": "1.0.0",
  "status": "ready", "checks": { "database": "ok", "provider": "ok", "challenge": "disabled" } }
```

`status` is `ready` (200) when the database and provider both answer, `degraded` (200)
when a release that **requires** the human check has no secret, `unavailable` (503)
otherwise. `checks.challenge` is `disabled` when `TURNSTILE_ENABLED` has the check off —
the shipped state, and the only place an operator can see which way the setting resolved —
and otherwise `ok` / `unavailable`. No secret name, model id, origin list or provider
message is ever returned.

## Errors

| HTTP | `error` | When | Client behaviour |
| --- | --- | --- | --- |
| 400 | `invalid_json` | Body is not JSON | Fix the caller |
| 400 | `invalid_content_type` | Not `application/json` | Fix the caller |
| 400 | `invalid_messages` | Role, shape, order, empty or control-laden text | Ask the visitor to rephrase |
| 400 | `too_many_messages` | More than 8 items | Trim the transcript |
| 400 | `message_too_long` | One message over 2000 characters | Split the message |
| 400 | `challenge_failed` | Siteverify refused, or the token is malformed | Re-run the widget |
| 401 | `unauthorized` | Missing, malformed, foreign-signed or tampered token | Get a new session |
| 401 | `token_expired` | Past `expires_at` | Get a new session, retry once |
| 403 | `forbidden_origin` | Origin not in `ALLOWED_ORIGINS` | Serve from a listed origin |
| 404 | `not_found` | Unknown route or method | — |
| 413 | `payload_too_large` | Body over 20000 bytes (declared or actual) | Trim the transcript |
| 413 | `input_too_large` | Transcript over 8000 characters | Trim the transcript |
| 429 | `rate_limited` | Visitor hourly or daily ceiling | Honour `retry_after`, show `limit` |
| 429 | `capacity_reached` | Global daily call ceiling **or** the neuron breaker tripped | Stop retrying for the day |
| 502 | `provider_failed` | The model errored, returned nothing, or an unknown shape | Offer Retry |
| 504 | `provider_timeout` | The model exceeded `PROVIDER_TIMEOUT_MS` | Offer Retry |
| 503 | `unavailable` | A required binding, secret, ledger or route precondition is missing | Retry later |

Every failure body is exactly `{ "ok": false, "error": "<code>" }` plus optional
`retry_after` / `limit`. Provider messages, D1 errors, SQL, stack traces and secret
names never reach the client — that is asserted by the test suite.

## Limits

Defaults, each overridable by the named variable:

| Limit | Default | Variable |
| --- | --- | --- |
| Body size | 20 000 B | fixed |
| Messages / turn | 8 | fixed |
| Characters / message | 2 000 | fixed |
| Characters / turn | 8 000 | fixed |
| Session TTL | 900 s (60–3600) | `SESSION_TTL_SEC` |
| Visitor calls / hour | 20 (1–1000) | `VISITOR_HOURLY_CALLS` |
| Visitor calls / day | 60 (1–5000) | `VISITOR_DAILY_CALLS` |
| Global calls / day | 2 000 | `GLOBAL_DAILY_CALLS` |
| Global neurons / day | 9 000 | `GLOBAL_DAILY_NEURONS` |
| Output tokens | 512 (≤ 1024) | `MAX_OUTPUT_TOKENS` |
| Provider timeout | 30 000 ms | `PROVIDER_TIMEOUT_MS` |
| Catalogue TTL | 300 000 ms | `CATALOG_TTL_MS` |

## Invariants

1. **The server owns the persona.** The system prompt is built in `core.js` and sent
   on every call. A client-supplied `system` role is refused, not merged, so prompt
   injection has no client-side entry point.
2. **Nothing conversational is persisted.** `intelligence_usage` holds counters only:
   scope, keyed hash, window, call count, neuron spend, breaker flag, timestamp.
3. **Fail closed.** A missing binding, secret, ledger write or challenge answer ends the
   request before inference. An unreachable Golden Folder catalogue is the one
   deliberate fail-open: the answer continues, and the model is told it has no
   catalogue authority, so it must not name Void tracks.
4. **Atomic ceilings.** Quota is spent by guarded `INSERT … ON CONFLICT DO UPDATE …
   WHERE blocked = 0 AND calls < ?` statements inside one `DB.batch`, judged by
   `meta.changes`. There is no read-then-write window to race.
5. **Compensation is exact.** A refund only returns a window this request actually
   charged; refunding a refused window would convert a hard ceiling into a trickle.
6. **Privacy-preserving identity.** Domain-scoped HMAC, never an IP, never a cookie,
   never a browser fingerprint.
7. **One seam for the model.** Everything model-specific is
   `providers['workers-ai'].complete()` plus `AI_MODEL` / `AI_PROVIDER`. Adding a vendor
   means adding a `complete()` entry and an `AI_PROVIDER` value — never a new route,
   response shape, or frontend change.
