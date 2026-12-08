# Void Intelligence — Phase 1 test report

Run locally on 2026-12-07 against `feature/void-intelligence-phase1` based on `a8a1d24`
(current `origin/main`). Nothing here deployed anything, contacted a production Worker, or
used a real model: the Worker suite stubs `AI.run`, and the browser suite stubs Turnstile and
serves the API from a loopback fixture.

## Backend — offline, no inference cost

```
$ node worker/intelligence/test/worker.test.mjs
PASSED 121/121  (void-intelligence, offline)
```

Covered, among the 121 — `GET /health` 5, CORS 8, `POST /v1/session` 16, `/v1/complete`
authentication 8, `/v1/complete` input validation 24, Quotas 15, Provider behaviour 14,
Catalogue and recommendations 9, Text hygiene 5, Privacy and persistence 4, Configuration and
packaging 13: session authentication and its failure modes, token expiry and
replay, Turnstile rejection (bad token, wrong hostname, spent challenge, missing secret,
Siteverify transport failure), exact-origin CORS (an allow-listed origin gets
`access-control-*`, an un-listed origin gets 403 on both preflight and simple request, a request
with no `Origin` is admitted without CORS headers, `Vary: Origin` is always present, and no
wildcard appears anywhere), per-visitor quota exhaustion with a real `Retry-After`, the global
neuron spend breaker (trips atomically, then refuses everything), malformed input of every shape
the client could produce, provider failure and provider timeout, and successful model responses
through the provider-neutral seam.

The harness is `node:sqlite` behind a D1 shim, so it exercises the real SQL — including the
guarded upserts judged by `meta.changes` — but not D1 itself.

## Frontend — real Chrome over CDP

```
$ node cdp-run.mjs scenario.mjs --port=9381
129/129 checks passed
exceptions: none
console errors: none
intelligence requests: {"requests":38,"sessions":5,"completes":14}
```

Screenshots: `%TEMP%\cdp-shots\vi-*.png` (per-viewport, LTR and RTL).

What the 129 prove, in the categories that matter:

- **Nothing happens unprompted.** With `CONFIG` left as placeholders the panel opens, explains
  itself, and issues **zero** requests. No request of any kind is made on page load.
- **Only the loopback fixture is contacted** in the armed run; no non-loopback request was
  attempted by this module, attributed by call stack so the page's own loaders are not
  miscounted as the panel's.
- **No storage, no audio, no autoplay.** `localStorage`, `sessionStorage`, `indexedDB`,
  `new Audio`, `HTMLMediaElement.play` and `mediaDevices.getUserMedia/getDisplayMedia` were all
  instrumented: an entire armed conversation wrote nothing, played nothing, opened no iframe.
  A reload leaves no conversation and no open panel.
- **Refusals are sentences, not leaks.** 429 → `Too many requests. Try again in 2 min.`;
  provider 502 → exactly the shipped string, with no status, error code, hostname or exception
  text; an over-length message is blocked client-side before it can be refused.
- **Context is bounded and honest.** The last turns only are sent; a refused exchange is asked
  once rather than stacked; the payload is `role`/`content` plus `lang` and nothing else.
- **Layout holds** at 360×640, 390×844, 768×1024, 1440×900 and 1280×560: the dialog fits, the
  composer stays on screen, the log is the only scroller, `overscroll-behavior: contain`, no
  horizontal overflow.
- **Persian** renders as a first-class locale: RTL flow, Vazirmatn, every chrome string
  localised, `dir="auto"` so a mixed-direction line renders as written, and a `fa-IR` browser on
  an English page still gets the Persian interface.
- **Track ids are never invented here.** The panel renders ids only from the server's response
  (an entry without a string id is dropped, capped at six), and it is the Worker that matches
  them against the live Golden Folder catalogue — 9 assertions in the backend suite. The folder
  button calls the page's own `VoidGolden.open()` and claims success only if
  `#void-golden-modal` actually opened; otherwise it says the folder is unavailable instead of
  pretending.

## Existing suites — no regression

Feature tree and a throwaway `a8a1d24` worktree, same commands:

| Suite | This branch | Baseline `a8a1d24` |
| --- | --- | --- |
| `tests/run-music-autohide.mjs` (Chrome) | 28/28 | 28/28 |
| `tests/run-signals-public.mjs` (Chrome) | 125/125 | 125/125 |
| `tests/run-identity-entry.mjs` (Chrome) | 78/80 | 78/80 |
| `tests/letters-api.test.mjs` | 47/48 | 47/48 |
| `tests/podcast-ux.test.mjs` | 33/34 | 33/34 |
| `tests/x-share-host.test.mjs` | 7/12 | 7/12 |
| `tests/local-api-override.test.mjs` | 25/25 | — |
| `tests/podcast-transfer.test.mjs` | 65 assertions | — |
| `tests/signals-public-static.test.mjs` | 93/93 | — |
| `scripts/check-support-release.mjs` | PASS | PASS |

The three failing checks in `run-identity-entry`, plus the `letters-api`, `podcast-ux` and
`x-share-host` failures, are pre-existing on `a8a1d24` and fail identically with and without this
branch; `run-identity-entry`'s `S3` cache-key check actually passes on this branch because the
assets are re-keyed.

One caveat, stated because it is honest: two checks (`M1` in the auto-hide suite, `I27` in the
identity suite) failed on one early run of this branch and passed on every run after, including
the run recorded above. Both sample a 0.5 s opacity transition and rail geometry, and the host was
busy with several Chrome instances at the time. They were never reproduced. Treat them as
harness timing, not as passing evidence for those two checks under load.

## What this does **not** prove

- No real Worker, D1, Turnstile widget or AI binding was contacted — nothing is deployed.
- No real model output was observed: the persona, its refusal behaviour and its Persian quality
  need one live turn with the approved deployment before anyone claims they are good.
- Not tested on the Chromium-70 Android TV shell, on a real phone, or with a keyboard-only pass
  through the rail (the layout CSS is written for those targets, the probe was desktop Chrome).
- `Retry-After` was verified as emitted, not as honoured by a client other than this panel.

## Addendum — 2026-12-08, "human verification is a setting"

Same discipline: loopback fixture, stubbed `AI.run`, no production Worker, no inference cost.
Branch `feature/intelligence-optional-verification` from `origin/main` `f005154`.

Backend, offline:

```
$ node worker/intelligence/test/worker.test.mjs
PASSED 140/140  (void-intelligence, offline)
```

The original 121 run with `TURNSTILE_ENABLED=1` in the harness environment, so every assertion
about a mandatory challenge still describes the enabled release. The 19 new ones cover the off
state and the boundary between them: a tokenless session minted with zero Siteverify calls, an
unset variable and a typo both meaning *off*, the four recognised enable words, a stale `token`
field ignored rather than refused, the session still expiring and still authenticating (a forged
bearer refused with zero AI calls), origin/CORS/IP/payload/limit ceilings all still enforced, no
body field able to flip the setting from either side, no new route, and the shipped
`wrangler.toml` pinned to `"0"`.

Frontend, real Chrome over CDP — four scenarios, 58 checks, all passing:

| Scenario | Mock policy | Result | What it pins down |
| --- | --- | --- | --- |
| `scenario-off` | `TURNSTILE_ENABLED=0` | 19/19 | no `challenges.cloudflare.com` request ever leaves the page, no script tag, `typeof turnstile === 'undefined'`, slot collapsed with 0 iframes, one tokenless session reused across turns and a cleared conversation, zero exceptions |
| `scenario-on` | `=1` | 16/16 | two boots: the real widget path still loads Cloudflare, says "Confirming you are human…", and ends in a named retry notice when unsolved; with a stubbed widget that answers, the slot arms at 65 px, collapses on token, and the session is minted **with** the token before the turn completes |
| `scenario-flip` | off, then on mid-conversation | 11/11 | a visitor already in the panel survives the deploy: a dead session returns `401 token_expired`, the discovery request then gets `400 challenge_failed`, the widget arms once, and the *same* turn completes without a second press and without an error notice |
| `scenario-fa` | `=0`, `navigator.language=fa-IR` | 12/12 | Persian chrome, `dir=rtl` on the dialog, ZWNJ preserved into the payload with `lang:"fa"`, and no verification wording in either language at any point |

The flip scenario is what found a real defect in the frontend: one retry flag covered both "my
session died" and "the server started asking for a check", so the second cause in the same turn
surfaced as a failure the visitor had not caused. `runAgain()` now allows one retry per cause.
`index.html` re-keys `void-intelligence.js` to `?v=20261208d` for that.

What the addendum does **not** prove: nothing here contacted the deployed Worker (whose live
version predates PR #34), no real Siteverify answer was validated against a real widget token, and
no real model turn happened. Deployment state is proven only by `wrangler deployments list` after
the owner deploys.

## Production release verification — 2026-12-08

This section supersedes the caveat above: the Worker **was** deployed from this host and the
numbers below are read back from it. `wrangler` was authenticated as the owner's account after
refreshing the cached OAuth token; no secret was printed, rotated or created.

Deploys, in order, each at 100% (`wrangler deployments list`, newest last):

| Version | Contents | Result |
| --- | --- | --- |
| `ec82dc88-6a91-4354-b8ea-afb2ef2af6b5` | the pre-existing live version | **rollback target** |
| `7aaaff24-9ac3-4b27-8eab-986890138465` | this branch's `core.js` + `TURNSTILE_ENABLED = "0"` | flag live |
| `6a1b2fa8-4b32-45cd-8935-01a78505d9e9` | plus the reasoning fix below | current |

The deploy ran from a copy **outside** the repository, because `wrangler.toml` in git keeps the
placeholder `database_id` on purpose and the real one has never been committed. The copy differed
from the committed file in exactly two lines: the real D1 id and `head_sampling_rate = 1`, which
matches what the live service already reported so a redeploy could not quietly change log sampling.
`core.js` and `worker.js` were byte-identical to the commit.

**What the setting does in production.** `GET /health` → `{"status":"ready","checks":
{"database":"ok","provider":"ok","challenge":"disabled"}}`. `POST /v1/session` with `{}` and
`Origin: https://minoodar.github.io` → **200 with a real `vi1.` token, `ttl_seconds` 900, and zero
Siteverify involved.** The same request carrying a stale `token` — what the previously published
page still sends — also returns **200**, so the flag change stranded nobody mid-release.

**Controls still biting after the deploy**, each measured live: stranger origin refused on both a
simple request and an `OPTIONS` preflight (403), a forged bearer refused (401 `unauthorized`) with
no model reached, unknown path 404, every response `Cache-Control: no-store` and `Vary: Origin`.
`wrangler` settings read-back after deploy: **zero differences** across all 17 variables versus the
committed file, all three secrets intact, D1 still `1929ff20-…`, AI binding intact, `usage_model`
still `standard`, observability unchanged.

**Quota accounting, observed in the D1 ledger.** Two successful turns plus one refused turn left
`global calls=3 neurons=19`, `visitor` daily `calls=2`, hourly `calls=2` — and the refused turn's
visitor windows at `0`, i.e. the refund-on-provider-failure path ran exactly as designed. A
tokenless session mint costs nothing: the ledger was empty after two of them.

### Defect found and fixed here: the model was spending the answer

The first real turn returned **502 `provider_failed`**. `gemma-4-26b-a4b-it` is a reasoning model
and `chat_template_kwargs.enable_thinking` defaults to `true`, so it consumed the entire budget in
`reasoning_content` and returned `content: ""` with `finish_reason: "length"` — measured against
the live API at **both 512 and 1024 tokens**, the ceiling in `LIMITS`. Empty text is correctly
refused by the provider seam, so every turn failed. Sending `enable_thinking: false` fixes it; the
two offline assertions now cover the argument and the fail-closed behaviour, so a reasoning-only
payload can never promote a chain of thought into the reply. That defect predates this PR — the
previously live version fails the same way — and `/health` cannot see it, because
`provider: "ok"` only proves the binding and the provider entry exist.

Real turns after the fix, through the deployed Worker: **en** 200 in 3.7 s, 606 in / 104 out
tokens, 9 neurons; **fa** 200 in 11.2 s, 607 / 160, 10 neurons, Persian returned with ZWNJ intact
and real artist names. No track id was invented in any turn. Offline suite after the change:
`PASSED 142/142`.

### Still open, and not fixed here

- **The Golden Folder catalogue never loads in production.** Every turn answers
  `catalog_available: false` and `recommendations: []`, so the panel degrades to an honest "the
  catalogue is unreachable" reply instead of naming tracks — while `GET /tracks` on the letters
  Worker returns 200 with 19 tracks in 0.73 s to the same headers from outside. The intelligence
  Worker's own fetch is what fails, and `loadCatalog`'s `catch (_)` discards the error label, so
  the cause is not yet isolable from the outside. Worth a follow-up: log `e.name` through the
  existing `deps.log` seam, which logs labels only, then re-measure. Recommendations were only ever
  tested against a stubbed fetch, so this is the first time the path ran for real.
- Dashboard-side only, unchanged by this release: the Turnstile widget stays Non-Interactive, and
  `TURNSTILE_ENABLED = "1"` plus a redeploy would require it again at any time.

## Live-site verification — 2026-12-08, after the merge

Everything below was measured in real Chrome against `https://minoodar.github.io/void/index.html`
with no stubs, no local server and no patching, from the shipped Pages bytes (md5 equal to the
`3dd2923` blobs) against the live Worker `6a1b2fa8`. Probes: `_tmp/live/prod-verify{1,2,3,4}.mjs`,
screenshots `_tmp/live/shots/`. The visitor counter was blocked and `DNT: 1` was sent.

**The release promise, on the live site.** Opening the panel through the real journey (press the
discovery disc → the tool rail reveals → press the triangle) produced **zero** requests to
`challenges.cloudflare.com`, **zero** injected Cloudflare script tags, **zero** iframes in the dialog,
and one tokenless `POST /v1/session` — in Latin script and again with `navigator.language` forced to
`fa-IR`. A typed English message and a typed Persian message each returned a **real model answer**, the
Persian one rendered RTL with its ZWNJ intact.

**Retry, proven as an event.** With `token_expired` (401) injected into exactly one `/v1/complete`, the
panel re-minted the session — the `/v1/session` POST count rose by one — and **answered the same turn
without a second press**, 3 of 3 attempts. The message that got answered was the one typed, asserted
against the rendered user bubble rather than the request payload.

**Error states.** A rapid second send produced the shipped ceiling sentence verbatim,
`Too many requests. Try again in 2 min.`, alongside a working "Try again" affordance, with no `tokens`,
`sitekey`, `provider`, `neurons`, `hmac` or `vi1.` anywhere in the dialog's visible text or attributes.

**Nothing else moved.** Music mode still entered on load with its audio element silent and paused and no
`AudioContext`; the podcast window stayed closed; the sky canvas and the aperture host stayed as shipped;
the Golden Folder button still opened its modal. Console errors and page exceptions: **none captured**. At
390×844 loaded at phone size the dialog fits the viewport, the composer stays reachable, nothing overflows
sideways, and the log keeps `overscroll-behavior: contain`.

**Not proven here, and why.**

- The 20 KB / 16-message body ceiling: this host's TLS connection to `workers.dev` resets before a 21 KB
  body finishes uploading (identical before the merge as after). The limit is covered offline and is
  server-side, so this is a missing receipt, not an open door.
- Some legs of the live pass were inconclusive on **transport**, not behaviour: session mints measured
  159–808 ms (median 238 ms) with roughly one in six ending in `ECONNRESET` after ~19 s, and one turn
  showed "The model took too long." while a neighbouring direct call answered in 1.1 s. `curl` reached
  `/health` four times in a row minutes later. An intermittent reset from this machine is not a product
  verdict.
- After the merge, `/health` still reads `challenge: "disabled"`, a tokenless `/v1/session` from the
  GitHub-Pages origin still returns 200 in a few hundred ms, and the letters Worker's `/tracks`,
  `/letters/count`, `/letters/quota`, `/visitors/stats` and `/site/updates` still answer 200 — the
  neighbours are unaffected. (`/visitors/hit` is POST-only; a GET 404 there is correct.)
- **`catalog_available: false` remains open**, now seen on further live turns, so folder recommendations
  do nothing in production yet. It fails soft and spends nothing.
