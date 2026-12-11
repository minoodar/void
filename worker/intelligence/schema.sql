-- Void Intelligence — Phase 1 schema.
--
-- Deliberately small. This database holds no conversation, no message, no prompt,
-- no raw IP and no user profile: only the counters that make the two ceilings
-- enforceable. Applying this file twice is harmless.
--
-- Target: the D1 database `void-intelligence-db`, a separate database from
-- `void-galaxy-letters-db`. Never point this at the letters database.

PRAGMA foreign_keys = ON;

/* Guarded counters, one row per (scope, identity, window).
 *
 *   scope 'visitor' — ident_hash is HMAC-SHA-256(IDENTITY_SALT, "intelligence:v1|<ip>").
 *                     A 64-character hex digest, never an address. window_key is
 *                     either YYYYMMDDHH (hourly ceiling) or YYYYMMDD (daily ceiling).
 *   scope 'global'  — ident_hash is the literal 'global'. window_key is YYYYMMDD.
 *
 * blocked is the spend breaker. settleSpend() sets it in the same statement that
 * records the spend, and both reservation statements refuse while it is 1, so a
 * ceiling crossed mid-flight stops further inference without a second round trip.
 * It resets on its own when the day window rolls to a fresh row.
 */
CREATE TABLE IF NOT EXISTS intelligence_usage (
  scope       TEXT    NOT NULL CHECK (scope IN ('visitor', 'global')),
  ident_hash  TEXT    NOT NULL CHECK (length(ident_hash) BETWEEN 6 AND 64),
  window_key  TEXT    NOT NULL CHECK (length(window_key) BETWEEN 6 AND 12),
  calls       INTEGER NOT NULL DEFAULT 0 CHECK (calls >= 0),
  neurons     INTEGER NOT NULL DEFAULT 0 CHECK (neurons >= 0),
  blocked     INTEGER NOT NULL DEFAULT 0 CHECK (blocked IN (0, 1)),
  updated_at  INTEGER NOT NULL CHECK (updated_at > 0),
  PRIMARY KEY (scope, ident_hash, window_key)
);

/* Drives the bounded prune in settleSpend() (window_key < cutoff day). Fixed-width
   keys make the lexicographic comparison equal to the chronological one. */
CREATE INDEX IF NOT EXISTS intelligence_usage_window_idx
  ON intelligence_usage (window_key);

-- Service state and aggregate-only request telemetry. No identity, prompt, or
-- conversation fields are stored here. Usage begins when this migration is applied.
CREATE TABLE IF NOT EXISTS intelligence_admin_settings (
  id            INTEGER PRIMARY KEY CHECK (id = 1),
  enabled       INTEGER NOT NULL CHECK (enabled IN (0, 1)),
  revision      INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0),
  updated_at    INTEGER NOT NULL CHECK (updated_at > 0),
  tracking_since INTEGER NOT NULL CHECK (tracking_since > 0)
);

INSERT OR IGNORE INTO intelligence_admin_settings (id, enabled, revision, updated_at, tracking_since)
VALUES (1, 1, 1, unixepoch(), unixepoch());

CREATE TABLE IF NOT EXISTS intelligence_usage_summary (
  period        TEXT NOT NULL CHECK (period IN ('all', 'day', 'month')),
  period_key    TEXT NOT NULL,
  requests      INTEGER NOT NULL DEFAULT 0 CHECK (requests >= 0),
  successes     INTEGER NOT NULL DEFAULT 0 CHECK (successes >= 0),
  failures      INTEGER NOT NULL DEFAULT 0 CHECK (failures >= 0),
  input_tokens  INTEGER NOT NULL DEFAULT 0 CHECK (input_tokens >= 0),
  output_tokens INTEGER NOT NULL DEFAULT 0 CHECK (output_tokens >= 0),
  input_known   INTEGER NOT NULL DEFAULT 0 CHECK (input_known >= 0),
  output_known  INTEGER NOT NULL DEFAULT 0 CHECK (output_known >= 0),
  neurons_estimated INTEGER NOT NULL DEFAULT 0 CHECK (neurons_estimated >= 0),
  updated_at    INTEGER NOT NULL CHECK (updated_at > 0),
  PRIMARY KEY (period, period_key)
);
