# Void — Production release & Support-panel integrity

## `main` is the GitHub Pages production branch

The public site **https://minoodar.github.io/void/** is published by GitHub Pages
**from the `main` branch** (Pages → Build and deployment → Source: *Deploy from a
branch*, branch `main`, root `/`).

- **A fix only becomes publicly visible once it reaches `main`.**
- **A successful push to any other branch does NOT update the live site.**
  Feature branches such as `chromium70-phase-a` are staging/integration branches;
  pushing to them changes nothing on the public URL while Pages source is `main`.
- **Do not "fix" production by switching the Pages source branch** to a feature
  branch as a shortcut. Feature branches can lack work that only exists on `main`
  (for example **Source Divides**), so switching the source would regress the live
  site. Integrate the fix into `main` instead.

## Frontend release procedure (Pages)

1. Back up the current `main` release state before editing.
2. Integrate the approved change **into the existing `main` files** — do not
   overwrite `main` wholesale with an older branch version, and do not discard
   unrelated or in-progress work.
3. Run the Support-panel integrity guard (below) and a focused browser check.
4. Create one clean commit on `main` and push to `origin/main`.
5. Wait for the **pages build and deployment** run to finish, then verify the
   **live bytes** (e.g. `void-support.js` and `void-qr.js` return HTTP 200 and the
   served file md5 equals the committed blob). A green Git push alone is not proof
   of a live release.

Pages (frontend) and the Cloudflare Worker (backend) are **separate** deployments.
A Pages push does not deploy D1/R2 or run migrations. The Worker is deployed by
Workers Builds on `main`; `.github/workflows/deploy-letters-worker.yml` is a
manual-only fallback. Do not conflate the two.

## Visitor identity release (Signals Phase 1)

`worker/letters/migrations/2026-11-28-signal-visitor-identity.sql` is additive: it
creates `signal_visitor_credentials`, `signal_visitor_dismissals` and
`signal_visitor_transfers` with their indexes, touches no existing table, and adds no
trigger. It is already represented in `schema.sql`, so a fresh database (Path A) needs
only `schema.sql`, and a legacy database (Path B) replays it last. Apply it to
**`void-galaxy-letters-db`** *before* the Worker that reads it is deployed — every
identity route answers `503 unavailable` when the D1 binding, the
`VISITOR_IDENTITY_SECRET` or these tables are missing, so an un-migrated database fails
closed rather than minting a half-identity.

The QR a visitor exports is the page's own address with the one-time transfer ticket in
the **fragment** (`…/void/#visitor=<32 hex>`); `transferUrl()` strips any search and
hash first. Fragments are not sent to the origin, so the ticket never reaches Pages
request logs, CDNs or `Referer`. The permanent visitor token is never in a URL, a log,
or a public response — only the ticket is. A page that already holds an identity is
asked before it rebinds, and the ticket is left unspent if the visitor declines.

## Podcast shelf on an identity transfer (Signals Phase 1, library addendum)

`worker/letters/migrations/2026-12-06-visitor-podcast-library.sql` is additive: it
creates `signal_visitor_library` and one expiry index, touches no existing table,
column, index or trigger, and adds no change-counter trigger — one visitor carrying
their own shows must never move `signal_state.version` and refetch everyone else's
sky. The row is `ON DELETE CASCADE` from `signal_visitors`, so deleting an identity
deletes its shelf. It is represented in `schema.sql`, so a fresh database (Path A)
needs only `schema.sql`; a legacy database (Path B) replays this file last.

**Publish Pages last.** Nothing breaks in the other orders — the Worker probes
`sqlite_master` for the table (cached ten minutes) and mints the transfer exactly as
before when it is missing, and a Worker from before the feature simply ignores the
extra request field — but a frontend that runs ahead of the backend would be
showing visitors a code that cannot carry anything. So the order is: **migration →
Worker deploy → Pages**. The frontend never claims a shelf is riding along until
the Worker's own answer says `attached: true`, and the identity panel says the same,
so a half-released backend degrades to yesterday's transfer rather than to a wrong
promise.

The shelf rides the **existing** ticket: no new secret, no new endpoint on the public
host, and no extra request from the visitor's point of view. An export carries one of
three answers about the shelf — the snapshot, nothing (older client, or a device that
knows it has no shows: both retire the stored snapshot), or `library_state:
"unavailable"` for a device that could not read its own library, which leaves that
snapshot alone. The payload is the snapshot `podcast-store.js` already keeps — show
titles, feed and cover URLs, cached
episode descriptions, ordering, queue, progress, saved episodes, speed and volume. It
is metadata only: a field whitelist whose URL slots accept absolute `http(s)` links
with no credentials, so a `data:` document (how audio smuggles itself into JSON) is
refused; the client stops at 49152 bytes and the Worker caps at 65536.

Lifetime is short by construction: the snapshot inherits the ticket's five minutes,
is re-armed once when a device actually receives it (so a restore that failed on a
full disk can be retried), and is deleted outright by that device's ack once the
write is confirmed. Nothing outlives a transfer that finished.

Frontend assets for this release share the cache key `?v=20261206c`:
`void-signals-api.js`, `void-podcast-transfer.js`, `void-signals-public.js`,
`void-identity.js`, `void-domains.js`, and `podcast-store.js` — the last is named in
two places (`index.html`'s script list is not one of them; it is the bundle array in
`void-domains.js` and `STORE_SRC` in `void-podcast-transfer.js`) and **must stay
identical in both**, because `podcast-store.js` has no UMD self-guard: a second,
stale cache URL would re-load an older copy over the global and drop `applyPayload`.
`tests/podcast-transfer.test.mjs` fails if those two keys diverge.

## Support-panel regression guard

The three-option Support panel must remain intact in every production release:

- **IRR / Donito** → opens `https://donito.me/u-b8wjr`
- **USDT (BEP20)** → the configured wallet address + its locally generated QR
- **BTC (BEP20)** → the configured wallet address + its locally generated QR

Files: `void-support.js`, `void-support.css`, `void-qr.js` (local QR encoder),
wired into `index.html` (stylesheet link, the `<button id="void-topnav-support">`
rail trigger, and the two deferred scripts). The wallet address is configured
once in `void-support.js`; never reconstruct or replace it.

### What the guard checks

`scripts/check-support-release.mjs` (no dependencies) **fails** when:

- `index.html` no longer references `void-support.js`, `void-qr.js` or `void-support.css`;
- `void-support.js` or `void-qr.js` is missing from the release;
- any of the three methods (`donito`, `btc`, `usdt`) is removed from `void-support.js`;
- the Support rail control reverts from the modal `<button>` to a plain link;
- the Donito target or the configured wallet address constant is missing.

It prints only PASS/FAIL labels and never prints the wallet address.

### Where it runs

- **CI:** `.github/workflows/release-integrity.yml` runs the guard on every
  **push to `main`** and **pull request targeting `main`** (and manually via
  *workflow_dispatch*). A broken Support panel turns the check red.
- **Locally, before publishing:**

  ```bash
  node scripts/check-support-release.mjs
  ```

  Exit code `0` = intact, `1` = broken. Keep it green before pushing to `main`.