-- Migration 2026-12-07: create the Void Intelligence Phase 1 counters.
--
-- New objects only, in a new database. Nothing here touches the letters schema,
-- the podcast worker, or any existing table. Idempotent: safe to run twice.
--
-- Apply with (owner-only, and only against the intelligence database):
--   cd worker/intelligence && wrangler d1 execute DB --remote --file=migrations/2026-12-07-intelligence-phase1.sql

PRAGMA foreign_keys = ON;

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

CREATE INDEX IF NOT EXISTS intelligence_usage_window_idx
  ON intelligence_usage (window_key);
