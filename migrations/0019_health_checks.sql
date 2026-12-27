-- Daily health check (Roy, 25/12/2026): one row per Brussels day with what was found,
-- so the Santé page shows a history and admins get one email on a day with a breakdown.
CREATE TABLE health_checks (
  day        TEXT PRIMARY KEY,                                     -- YYYY-MM-DD, Brussels time
  level      TEXT NOT NULL CHECK (level IN ('ok', 'warn', 'danger')),
  problems   TEXT NOT NULL,                                        -- JSON: [{ "level": "...", "text": "..." }]
  checked_at TEXT NOT NULL,
  mailed_at  TEXT                                                  -- when the alert email went out, if any
);
