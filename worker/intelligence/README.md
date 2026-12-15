# worker/intelligence — Void Intelligence (Phase 1)

A specialised **music and songwriting assistant** behind the existing triangle button:
discovery and recommendations, music/cultural knowledge, lyric writing and revision,
prompt-crafting for AI music tools, and explanation of those tools' limits. It is not a
general chatbot, it never acts on its own, and there is no voice, microphone, background
call or persistent memory.

- Contract: [API.md](API.md)
- Frontend: `void-intelligence.js`, `void-intelligence.css` at the repository root
- Runtime: Cloudflare Worker + Workers AI + one dedicated D1 database
- Status: **implemented and tested locally; not deployed.** Every production step below
  needs the owner.

## Files

| File | Role |
| --- | --- |
| `worker.js` | Entrypoint. Exports only the `fetch` handler (workerd requirement). |
| `core.js` | All logic: config, Turnstile, tokens, validation, quotas, catalogue, provider seam, routing. Every function is exported so the test can drive it directly. |
| `schema.sql` | Fresh-install schema for quota counters, service state, and aggregate usage. |
| `migrations/2026-12-07-intelligence-phase1.sql` | The same table as an additive, idempotent migration. |
| `migrations/2026-12-11-admin-control-usage.sql` | Enables the admin control and aggregate-only usage accounting. |
| `wrangler.toml` | Bindings and non-secret variables. |
| `test/worker.test.mjs` | Offline assertions — no network, no wrangler, no inference cost. |
| `TEST-REPORT.md` | What was actually run on 2026-12-07, with the baseline comparison and the limits of that evidence. |

## Bindings

| Binding | Kind | Notes |
| --- | --- | --- |
| `DB` | D1 | **`void-intelligence-db` — a new, dedicated database.** Never the letters database: AI quota rows must not share a privacy boundary or a blast radius with letters. |
| `AI` | Workers AI | Adds `env.AI.run(model, { messages, … })`. Requires Workers AI enabled on the account. |
| `IDENTITY_SALT` | secret | Keys the visitor hash. Rotate → every session token dies and quota windows start clean. |
| `SESSION_SIGNING_KEY` | secret | Signs session tokens. Rotate → sessions are invalidated, nothing else. |
| `TURNSTILE_SECRET` | secret | Server-side Siteverify secret. Unused while `TURNSTILE_ENABLED` has the check off. |
| `TURNSTILE_ENABLED` | var | Human verification on or off, read **once** in `resolveConfig`. Shipped as `"0"`: a session is minted without a challenge token. `1`/`true`/`on`/`yes` make the token mandatory again; anything else — including a typo — leaves it off, and `/health` says which. A redeploy, never a code change. |
| `INTELLIGENCE_ADMIN_SECRET` | secret | At least 32 random characters; shared only with the Letters Worker as a server-to-server credential. Never sent to a browser. |

`wrangler.toml` deliberately contains **no** plaintext secret. Local development reads
`.dev.vars` (git-ignored).

## Before the first deploy (owner only)

```bash
cd worker/intelligence
npm install                      # wrangler 4.160.0, pinned

wrangler d1 create void-intelligence-db
#   copy the printed database_id into wrangler.toml over the placeholder
#   00000000-0000-4000-8000-000000000000 — deploying with the placeholder must fail loudly

wrangler d1 execute DB --remote --file=migrations/2026-12-07-intelligence-phase1.sql
wrangler d1 execute DB --remote --file=migrations/2026-12-11-admin-control-usage.sql
wrangler d1 execute DB --remote --file=schema.sql        # optional: idempotent backstop

wrangler secret put IDENTITY_SALT          # >= 32 chars, high entropy
wrangler secret put SESSION_SIGNING_KEY    # >= 32 chars, different from the above
wrangler secret put TURNSTILE_SECRET
wrangler secret put INTELLIGENCE_ADMIN_SECRET # use the same high-entropy secret in worker/letters

wrangler deploy
curl -s https://void-intelligence.<subdomain>.workers.dev/health
```

Use the positional binding `DB`, not a display name — `wrangler` resolves it through the
confirmed `database_id` in `wrangler.toml`, which is what the letters backend also does.

**Nothing here runs from this machine.** There are no Cloudflare credentials in this
checkout, and this task explicitly forbade creating or changing production resources.
The commands above are a hand-off, not something an agent has executed.

## Admin service control and usage

The existing `?admin=true` panel login continues to authenticate against the Letters
Worker. Its authenticated API proxies Intelligence admin calls over the Letters `INTELLIGENCE`
service binding, so the request never leaves Cloudflare's network
using `INTELLIGENCE_ADMIN_SECRET`; this separate credential must be configured as a
Worker secret in both `worker/intelligence` and `worker/letters`. It is never included
in frontend code. The Intelligence Worker itself checks the credential on each admin
request. Apply the additive admin/usage migration before deploying code that reads the
new tables; it seeds the service as enabled to preserve current behavior.

Usage summaries begin when that migration is applied; historical requests cannot be
reconstructed. Daily and monthly periods use UTC. Input/output/total tokens are shown
only when Workers AI returned token counts for every successful request in that period.
Neurons are explicitly estimates calculated from reported token counts where present,
otherwise from the existing conservative text-length estimate and the model rate table.
Request totals count valid, authenticated completion attempts, including service-disabled,
quota and provider failures; unauthenticated and malformed requests are excluded. Failed
requests have no authoritative per-request Neuron billing data, so failed-call Neurons are
not claimed. Aggregate summaries contain no prompts, conversations, raw IP addresses,
or per-visitor identifiers.

## Turnstile and the frontend

- Create one Turnstile **Widget** for the site(s) the page is served from
  (`minoodar.github.io`, `void.runs-at.dev`), Interactive mode, and keep the hostname
  restriction **on** — `core.js` also refuses a token whose reported hostname is not in
  `TURNSTILE_HOSTNAMES`, so a widget left on "any hostname" is still not a hole.
- Put the widget's **sitekey** (a public value, already shipped in the page source) in
  `TURNSTILE_SITEKEY` inside `void-intelligence.js`. It is not a secret; the secret is
  `TURNSTILE_SECRET`, which never leaves the Worker.
- Cloudflare's all-pass test sitekey `1x0000000000000000000000000000000AA` (and its
  always-failing `2x…` / `3x…` siblings) are valid only for `localhost` — which is why
  `ENVIRONMENT=local-dev` skips the hostname check.

## Human verification is a setting, not a page decision

This release ships `TURNSTILE_ENABLED = "0"`: visitors open the panel, send a message and
get an answer without completing a challenge. `void-intelligence.js` learns that by posting
`{}` to `/v1/session` once per page view — `200` means no check is required and carries the
session, so `challenges.cloudflare.com` is never fetched and no widget is rendered; `400
challenge_failed` means it is, and the panel runs the widget path from PR #34/#35 unchanged.
Nothing in the page reads or stores the policy, so it cannot be talked around from the client.

**Turning it back on is one line and one deploy:** set `TURNSTILE_ENABLED = "1"` in
`wrangler.toml` (or the dashboard's Variables pane) and `wrangler deploy`. Neither the
frontend nor Pages needs a rebuild — the same shipped page arms the widget again on its own.
A visitor already sitting in the panel is not stranded by that deploy: the next turn they send
discovers the change (`400 challenge_failed`, or `401 token_expired` for a session that outlived
the switch), arms the widget, and finishes the same turn without a second press of Send. That
handoff is what the `flip` browser probe covers — see `TEST-REPORT.md`.

Disabling the challenge removes the human-verification step and nothing else. Still enforced
with it off, and covered by the offline suite: the exact-origin allowlist, a required
`CF-Connecting-IP`, the HMAC-signed 900-second session, the 20 KB / 8-message / 2,000- and
8,000-character input limits and control-character refusal, the per-visitor 20/hour and
60/day ceilings, the global 2,000-call and 9,000-neuron ceilings with the spend breaker, and
provider timeout/error handling with its compensation. `/v1/session` still spends no quota.

What this trades, plainly: with the check on, a scripted client had to solve a Cloudflare
challenge per session; with it off, an attacker can mint sessions freely and each new source
address brings a fresh 20/hour. The global ceilings are what bound the damage, and they are
unchanged. That is why the control belongs on the server and why the toggle is worth keeping.

A future admin-panel control ("Human verification (Turnstile)") cannot reuse the letters
Worker: `void-intelligence` has no admin route, no admin secret, and no binding to
`void-galaxy-letters-db`, and it must not gain one. The proposal is a row in this Worker's
own D1 behind an `ADMIN_SECRET`-style route — see `PROPOSAL-admin-turnstile-toggle.md` — and
until it exists, this variable is the only switch.

## Local development

```bash
cd worker/intelligence
cp .dev.vars.example .dev.vars      # fill in test values
npx wrangler dev --local --port 8790
node test/worker.test.mjs           # 142 offline assertions
npm test
```

The test harness loads the real `core.js` against an in-memory `node:sqlite` database
behind a D1 shim, with the model and Siteverify stubbed. **Passing tests prove code
behaviour only, never deployment state** — see RELEASE.md.

## Model choice

Default: `@cf/google/gemma-4-26b-a4b-it`, set once as `AI_MODEL` in `wrangler.toml` and
read only through `cfg.model`. Checked against the Workers AI catalogue and pricing
pages on 2026-12-07: available on the free plan, multilingual including Persian,
9,091 / 27,273 neurons per million input / output tokens ⇒ roughly 20–25 neurons per
turn, so the `GLOBAL_DAILY_NEURONS = 9000` breaker sits under the 10,000 Neurons/day
free allocation instead of silently spilling into paid usage.

**This model thinks by default, and that has to be switched off.** `gemma-4-26b-a4b-it` is a
reasoning model: with `chat_template_kwargs.enable_thinking` left at its `true` default it
spends the entire `max_tokens` budget on `reasoning_content` and returns `content: ""` with
`finish_reason: "length"`. Measured against the live API on 2026-12-08 at both 512 and 1024
tokens — the ceiling in `LIMITS` — so every turn became a `502 provider_failed`. The provider
seam sends `enable_thinking: false`, which costs nothing worth naming (4.5 neurons for a short
turn) and answers correctly in English and Persian. Reasoning is also the wrong product here:
the persona already decides what to say, and a hidden second draft is not something a chat
panel should pay for or render.

Re-confirm before deploying: the catalogue changes. Switching models is a config edit; switching
**provider** is one new `complete()` entry in `providers` plus `AI_PROVIDER` — no route,
response-shape or frontend change. Note that `/health`'s `provider: "ok"` only proves the `AI`
binding and a provider entry exist — it has never called a model, so it cannot tell you the
model answers. Prove inference with a real turn.

## Frontend (repository root)

`void-intelligence.js` binds the existing `#void-topnav-intelligence` triangle to the new
`<dialog>`; `void-intelligence.css` styles it from the shared glass tokens. Two placeholders
must be filled before it can reach a Worker, both in the `CONFIG` object at the top of
`void-intelligence.js`:

- `base` — the deployed Worker origin (`https://void-intelligence.minoodar.workers.dev` is the
  intended value, not a claim that it exists).
- `sitekey` — the Turnstile sitekey.

Until both are filled the panel opens, says it is not configured, and sends nothing: the
module refuses to fetch and never touches Turnstile. A loopback override
(`__VOID_INTELLIGENCE_BASE__` / `__VOID_INTELLIGENCE_SITEKEY__`, `127.0.0.1`/`localhost` only)
exists for local runs and is refused for any other origin.

Two things the browser probes established, worth knowing before reviewing the code:

- **The triangle is behind the site's existing gating, not new gating.** The page boots into
  Music Mode (`index.html`, `window.VoidMusic.enter()`) which hides `#void-topnav`, and the
  rail itself is reveal-gated (`body.is-tools-revealed`, collapsing ~4.2 s after the last
  interaction). Reaching the assistant needs the same gesture that reaches Golden Folder and
  Creator. Nothing here changes that.
- **Presence governance is untouched.** `void-aperture-host.js` still returns
  `{ granted: false, code: 'ai-backend-not-approved' }` from `requestAwakened()`, so the
  aperture does not wake because this feature exists. Its comment ("the triangle stays inert")
  is now only true of the aperture's own contract, not of the button; that file was deliberately
  left alone because it belongs to another workstream.

## Out of scope for Phase 1 (by design)

Streaming responses, multi-agent orchestration, embeddings / vector search / RAG, R2,
Durable Objects, KV, queues, cron, voice input or output, stored conversation history,
account-level identity, tool/function calling, automatic playback of anything, and any
change to `worker/letters` or `worker/podcast`.
