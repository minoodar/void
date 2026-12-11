-- Additive admin control and aggregate usage telemetry for Void Intelligence.
-- No conversation text, prompt data, IP, or per-visitor identifiers are stored.
-- Apply to void-intelligence-db before deploying the Worker code.

CREATE TABLE IF NOT EXISTS intelligence_admin_settings (
  id             INTEGER PRIMARY KEY CHECK (id = 1),
  enabled        INTEGER NOT NULL CHECK (enabled IN (0, 1)),
  revision       INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0),
  updated_at     INTEGER NOT NULL CHECK (updated_at > 0),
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
