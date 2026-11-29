-- Migration 2026-11-28: Void Signals portable anonymous visitor identity.
-- Dismissal of an automatic notification becomes per-visitor and cross-device,
-- which needs an authority nothing in this schema provided: every existing
-- "who" is an IP-derived HMAC bucket, not a principal that survives a new
-- network, a fresh profile or a second device.
-- Additive only: no existing table, column, index or trigger is altered or dropped.
-- Safe to run once on an existing D1 database:
--   cd worker/letters && wrangler d1 execute DB --remote --file=migrations/2026-11-28-signal-visitor-identity.sql
--
-- Design notes carried into schema.sql:
--   * The device token is a bearer credential and is never stored. Its row is
--     addressed by credential_hash, an HMAC of the token under LETTER_SALT, so a
--     database dump cannot be spent as a set of identities and the token cannot be
--     recovered from the row. Nothing here is derived from an IP address; the
--     issuer_hash bucket exists only to cap issuance per network-hour and never
--     participates in identity, dismissal or visibility.
--   * identity_id is the principal and is server-issued, so one identity can carry
--     several credentials (one per device) and a transfer rebinds a credential to
--     another identity without touching a single dismissal row.
--   * Dismissals reference signal_messages.id, and signal_messages is never written
--     by a dismissal: one visitor's sky can never consume or release the global
--     sixty-slot capacity, revoke a message, or change what anyone else is served.
--   * There is deliberately NO change-counter trigger on these tables. signal_state
--     version is global and every other trigger in this file family means "the
--     shared catalogue moved"; a per-visitor bookkeeping write must not look like
--     that, or one visitor's click would refetch the feed for everybody.
--   * Retention is bounded in the Worker, not by a scheduler: an idle credential, a
--     consumed transfer code and a dismissal whose message can no longer be
--     delivered are all deleted by the sweeps on the write paths. Dismissal
--     retention can never resurrect a notification, because an automatic message is
--     eligible for only 24 hours after publication and the retention window is 90
--     days.
--   * Transfer codes are single-use and short-lived, and only their hash is stored,
--     for the same reason as the credential: the code is authority, so it is written
--     once, spent once, and then is worthless.
--   * created_by on signal_messages stays exactly what it always was — a
--     self-declared admin label. It is used only to decide which messages dismissal
--     may apply to (the automatic author namespace), never to identify a visitor.

CREATE TABLE IF NOT EXISTS signal_visitors (
  identity_id  TEXT PRIMARY KEY,             -- opaque 32-hex, server-issued, never reused
  created_at   INTEGER NOT NULL,             -- Unix seconds, when the identity first appeared
  last_seen_at INTEGER NOT NULL              -- Unix seconds, coarse activity for idle retention
);

-- One row per device credential. credential_hash is keyed, so this table is not a
-- list of spendable tokens even if it leaks; identity_id is what the dismissal rows
-- are keyed by.
CREATE TABLE IF NOT EXISTS signal_visitor_credentials (
  credential_hash TEXT PRIMARY KEY,          -- HMAC(token, LETTER_SALT) within the visitor scope
  identity_id     TEXT NOT NULL,             -- the principal this device currently carries
  issuer_hash     TEXT DEFAULT NULL,         -- keyed network bucket, issuance caps only
  created_at      INTEGER NOT NULL,          -- Unix seconds, issuance time
  last_seen_at    INTEGER NOT NULL,          -- Unix seconds, bumped on use, retention anchor
  FOREIGN KEY(identity_id) REFERENCES signal_visitors(identity_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_signal_visitor_credentials_identity ON signal_visitor_credentials(identity_id);
CREATE INDEX IF NOT EXISTS idx_signal_visitor_credentials_issuer ON signal_visitor_credentials(issuer_hash, created_at);
CREATE INDEX IF NOT EXISTS idx_signal_visitor_credentials_seen ON signal_visitor_credentials(last_seen_at);

-- Dismissed automatic notifications, one row per (identity, message). The composite
-- key makes a repeat click a no-op rather than a second record, so the operation is
-- idempotent at the storage layer instead of only by convention.
CREATE TABLE IF NOT EXISTS signal_visitor_dismissals (
  identity_id  TEXT NOT NULL,
  signal_id    TEXT NOT NULL,
  dismissed_at INTEGER NOT NULL,             -- Unix seconds, retention anchor
  PRIMARY KEY (identity_id, signal_id),
  FOREIGN KEY(identity_id) REFERENCES signal_visitors(identity_id) ON DELETE CASCADE,
  FOREIGN KEY(signal_id) REFERENCES signal_messages(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_signal_visitor_dismissals_signal ON signal_visitor_dismissals(signal_id);
CREATE INDEX IF NOT EXISTS idx_signal_visitor_dismissals_time ON signal_visitor_dismissals(dismissed_at);

-- Explicit export tickets. code_hash keys the row so a spent or guessed code cannot be
-- read back as a capability; used_at is set in the same transaction that mints the
-- receiving credential, which is what makes double-spend impossible.
CREATE TABLE IF NOT EXISTS signal_visitor_transfers (
  code_hash   TEXT PRIMARY KEY,              -- HMAC(code, LETTER_SALT) within the transfer scope
  identity_id TEXT NOT NULL,                 -- the identity being carried to another device
  created_at  INTEGER NOT NULL,              -- Unix seconds
  expires_at  INTEGER NOT NULL,              -- Unix seconds, short TTL by design
  used_at     INTEGER DEFAULT NULL,          -- Unix seconds, NULL until spent
  FOREIGN KEY(identity_id) REFERENCES signal_visitors(identity_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_signal_visitor_transfers_identity ON signal_visitor_transfers(identity_id, created_at);
CREATE INDEX IF NOT EXISTS idx_signal_visitor_transfers_expiry ON signal_visitor_transfers(expires_at);
