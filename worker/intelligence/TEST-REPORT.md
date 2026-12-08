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
- **Refusals are sentences, not leaks.** 429 → "Too many requests … try again in 2 min";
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
