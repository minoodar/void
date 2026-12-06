-- Migration 2026-12-06: the podcast library rides an identity transfer.
-- An anonymous identity already moves from one device to another on a single-use,
-- five-minute QR ticket. This adds a temporary, metadata-only snapshot of that
-- identity's podcast library, so a transferred identity arrives with the shows it
-- was listening to rather than an empty sky.
-- Additive only: no existing table, column, index or trigger is altered or dropped.
-- Safe to run once on an existing D1 database:
--   cd worker/letters && wrangler d1 execute DB --remote --file=migrations/2026-12-06-visitor-podcast-library.sql
--
-- Design notes carried into schema.sql:
--   * One row per identity, addressed by identity_id and NOT by the ticket's
--     code_hash. The ticket is spent the instant the library becomes reachable, so
--     keying it by code_hash would turn a one-time QR into a thirty-minute bearer
--     secret that anyone who photographed it could replay for somebody's shelf.
--     Addressed by identity instead, the only device that can read the payload is
--     the one whose credential now resolves to that principal, and the spend rule
--     for transfer codes stays exactly as it was.
--   * The payload is library metadata — show titles, feed URLs, cover-image URLs,
--     cached episode descriptions, ordering, queue, progress, saved episodes and the
--     playback preferences. Audio is never part of it and the Worker has no route
--     that would accept a file: the payload is built from a field whitelist whose URL
--     slots only accept absolute http(s) links with no credentials, so an inlined
--     data: document (which is how audio or artwork smuggles itself into a JSON blob)
--     is refused rather than stored. Size is capped twice, in the client that builds
--     it and in the Worker that stores it.
--   * Short-lived by construction: it inherits the ticket's five minutes, gains one
--     more window when a device actually receives it (so a restore that failed can be
--     retried), and is deleted outright when that device confirms the restore worked.
--     Nothing here outlives a transfer that finished, and nothing here survives the
--     sweep of a transfer that never happened.
--   * There is deliberately NO change-counter trigger on this table, exactly as for
--     the other visitor tables: one visitor carrying their own shows must never move
--     signal_state.version and refetch every other visitor's sky.
--   * Deleting the identity deletes the payload with it (ON DELETE CASCADE), which is
--     how a bookkeeping row can never outlive the principal it describes.
--   * Retention is bounded in the Worker's existing sweeps, not by a scheduler, and a
--     database where this table does not exist yet answers as though no library had
--     been attached, so the Worker can be deployed before the migration is applied.

CREATE TABLE IF NOT EXISTS signal_visitor_library (
 identity_id TEXT PRIMARY KEY,               -- the principal this payload belongs to
 payload TEXT NOT NULL,                      -- metadata-only podcast JSON, capped in the Worker
 bytes INTEGER NOT NULL,                     -- UTF-8 length of payload, for the cap and for ops
 shows INTEGER NOT NULL DEFAULT 0,           -- subscribed shows in the snapshot
 created_at INTEGER NOT NULL,                -- when this snapshot was attached
 expires_at INTEGER NOT NULL,                -- ticket TTL, re-armed once delivered
 delivered_at INTEGER DEFAULT NULL,          -- set the first time a device received it
 FOREIGN KEY(identity_id) REFERENCES signal_visitors(identity_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_signal_visitor_library_expiry ON signal_visitor_library(expires_at);
