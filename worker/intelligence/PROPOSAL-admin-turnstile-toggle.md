# Proposal — an admin-panel control for Human verification (Turnstile)

**Status: not implemented.** No table, no route, no secret and no panel code described here
exists in this release. `README.md` §"Human verification is a setting, not a page decision"
covers what *is* shipped: the Worker-side `TURNSTILE_ENABLED`, which needs a redeploy to
change. This document is the concrete plan for the no-redeploy version, for a separate phase.

## Why it cannot reuse what already exists

| Fact | Evidence |
| --- | --- |
| The letters Worker has a working admin auth pattern worth copying. | `worker/letters/worker.js:487-502` `adminAuthorized()`: `Authorization: Bearer` compared over SHA-256 digests with an XOR accumulate, 503 when the secret is missing or under 16 chars, 401 with no header, 403 on a mismatch; one `/admin/` choke point at `:154` with the rate check running *before* the secret check. |
| No settings or feature-flag table exists anywhere. | 27 tables in `worker/letters/schema.sql`, none key/value; the closest mutable server state is `star_profile_versions.settings` (JSON presentation config) and the `domain_state` / `signal_state` singletons, which hold only a version counter. |
| The intelligence Worker cannot see the letters database. | `worker/intelligence/wrangler.toml` declares exactly two bindings, `AI` and `DB` → `void-intelligence-db`. Letters is reachable only over its public HTTP `/tracks`. |
| The intelligence Worker has no admin route and no admin secret. | `handleRequest` dispatches `/health`, `/v1/session`, `/v1/complete` and nothing else. |
| The panel's transport is bound to one Worker. | `void-admin.js:13` base = `https://void-galaxy-letters.minoodar.workers.dev`; `shell.api()` attaches the sessionStorage Bearer at `:227`. Zero references to `intelligence` or `turnstile`. |

Pointing `void-intelligence` at `void-galaxy-letters-db` to read a flag would put an AI spend
switch inside the letter-privacy blast radius, and sharing one `ADMIN_SECRET` between the two
Workers means one leak ends both. Neither is worth it for one row.

## Design

### Storage

`worker/intelligence/migrations/2026-12-XX-intelligence-settings.sql`, mirrored in
`worker/intelligence/schema.sql`, additive and idempotent:

```sql
CREATE TABLE IF NOT EXISTS intelligence_settings (
  key        TEXT    NOT NULL PRIMARY KEY CHECK (length(key) BETWEEN 1 AND 64),
  value      TEXT    NOT NULL CHECK (length(value) <= 64),
  updated_at INTEGER NOT NULL CHECK (updated_at > 0),
  updated_by TEXT    NOT NULL DEFAULT '' CHECK (length(updated_by) <= 32)
);
```

One row: `('turnstile_enabled', '0', <unix s>, 'admin')`. Absent row means the shipped
default, which is off — so the migration changes nothing about behaviour until someone
writes it, and the product decision stays in code rather than in a row an operator might
delete.

### Resolution order

```
TURNSTILE_ENABLED (env)      an operator's explicit, deploy-pinned value. Wins if set.
  └─ intelligence_settings   the admin-panel value, when the env var is absent
       └─ false              shipped default: no challenge required
```

Keeping the env var as the override matters: a database that can be edited by whoever holds
the admin secret should never be able to out-vote a value the owner pinned in
`wrangler.toml` during an incident, and an emergency "no code, no dashboard, just pin it"
path is worth having.

### Read path

`resolveConfig` is synchronous today; a D1 read is not. One awaited seam in `handleRequest`
(`core.js`, already `async` and already holding `deps`):

```js
const cfg = await resolveConfigAsync(env, deps, nowMs);   /* cfg.challengeRequired below */
```

and in it:

```js
let flag = { value: null, readAt: 0 };        /* module scope, per isolate */
const FLAG_TTL_MS = 30000;

async function challengeRequiredFromDb(env, deps, nowMs) {
  if (!env.DB) return flag.value;
  if (nowMs - flag.readAt < FLAG_TTL_MS) return flag.value;
  try {
    const row = await env.DB.prepare(
      "SELECT value FROM intelligence_settings WHERE key = 'turnstile_enabled'").first();
    flag = { value: row ? row.value === '1' : false, readAt: nowMs };
  } catch (_) {
    /* A database that will not answer is not permission to change the policy: keep the
       last value this isolate read, and fall back to the shipped default only when it has
       never read one. */
    flag = { value: flag.value === null ? false : flag.value, readAt: nowMs };
  }
  return flag.value;
}
```

Thirty seconds, because the point of the feature is "an admin flips it and the site follows
within a breath", while one indexed single-row read per isolate per half minute is free. The
cache is deliberately not shared across isolates: two isolates disagreeing for 30 s about
whether a chat needs a captcha has no security consequence, since the ceilings are enforced
per request at `/v1/complete` regardless.

### Routes

`POST /admin/settings` on the intelligence Worker, one body:

```http
POST /admin/settings
Authorization: Bearer <INTELLIGENCE_ADMIN_SECRET>
Origin: https://minoodar.github.io
Content-Type: application/json

{ "key": "turnstile_enabled", "value": "1" }
```

- **Allowlist, not a general setter.** `key` must be exactly `turnstile_enabled`; anything
  else is `400 invalid_setting`. A panel that can write arbitrary keys is a code-execution
  shaped hole.
- `value` must be `'0'` or `'1'`.
- **Reads come from `/health`**, which already reports `checks.challenge` as `ok` / `disabled`
  with no new surface and no new leak: the panel shows the same word the operator curls.
- `adminAuthorized()` copied from the letters Worker with the same three answers (503 unset
  secret, 401 no header, 403 mismatch) and the same ordering: throttle first, secret second,
  counter bump only for a presented-but-wrong credential.
- Throttling needs somewhere to count. Do **not** relax the
  `intelligence_usage.scope CHECK (scope IN ('visitor','global'))` for it — that table is the
  spend ledger and the file that reasons about it is the one this feature must not muddy. A
  second two-column table (`scope`, `bucket`, `hits`) with the letters `letter_limits` shape is
  the honest cost.
- Fail closed if `INTELLIGENCE_ADMIN_SECRET` is absent: the route answers `503` and the flag
  falls back to env/default. The Worker must never be one typo'd secret away from an open
  toggle.
- No cookie, no `credentials: 'include'`, exact-origin only — the same rules `/v1/*` uses, so
  the admin route adds no new CSRF surface. A `Bearer` in a header is not readable by a
  cross-site form.

### Panel

`void-intelligence-admin.js`, loaded only behind the existing `?admin=1` gate, reusing
`void-admin.js`'s shell but with its own base and its own sessionStorage token key
(`voidIntelAdmin.token.v1`): a distinct secret should not share storage with the letters one.

One row in the panel:

> **Human verification (Turnstile)** — currently **off**. Visitors reach the assistant without
> a challenge. Quotas, ceilings and origin checks are unaffected.
> `[Enable]` / `[Disable]`

Buttons issue the POST above and repaint from the answer plus a follow-up `/health`, so what
the panel displays is the Worker's own statement rather than an optimistic label.

### What the frontend needs

Nothing. The page asks `/v1/session` per view and obeys the answer, which is why a toggle
implemented here takes effect without a Pages release, a bundle rebuild or a cache-key bump.
If a no-redeploy toggle is ever added to a *different* decision that the page must know before
it renders, that is the moment to add `GET /v1/config` — and the "exactly the three documented
routes exist" test in `test/worker.test.mjs` is the guard that makes such a change loud rather
than quiet.

## Order of work

1. Owner approves the scope of this document.
2. Migration + `schema.sql` + code + tests in one branch; suite green offline.
3. Owner applies the migration to `void-intelligence-db` (`wrangler d1 execute DB --remote
   --file=…`), then deploys, then `wrangler secret put INTELLIGENCE_ADMIN_SECRET`.
   Order matters only in that the code reads a table it must not assume exists: the read is
   wrapped, so a pre-migration database simply keeps using the env value.
4. Panel section in a follow-up commit once the route exists.
5. Prove it live: flip from off to on and back, watching `/health` and one real panel
   conversation each way, and confirm the widget reappears without any Pages change.

## Decisions this proposal needs from the owner

1. Env-wins-over-D1, or D1 always wins? (This document says env wins, for incident pinning.)
2. A new `INTELLIGENCE_ADMIN_SECRET`, or reuse the letters `ADMIN_SECRET`? (This document says
   a new one; reuse couples two blast radii for no gain.)
3. Cloudflare Access in front of `/admin/*` as well as the secret? The letters Worker has no
   such guard; adding it here would make the two panels behave differently.
4. Whether "off" should also be the state during an outage of the settings read, or whether a
   release that has been running with the check on should keep it on when the database is
   unreadable. (This document says: keep the last value the isolate read.)
