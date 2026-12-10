-- Flunter: one account for all of Runia (the setters' calling tool). The key is stored encrypted
-- like the Lemlist keys; the sync state comes into use once the sync is built (after Phase 0).
CREATE TABLE flunter_account (
  id           INTEGER PRIMARY KEY CHECK (id = 1),
  key_enc      TEXT NOT NULL,
  key_last4    TEXT NOT NULL,
  org_name     TEXT,
  connected_at TEXT NOT NULL,
  last_run_at  TEXT,
  last_ok_at   TEXT,
  last_error   TEXT,
  cursor       TEXT          -- where the next sync continues (format decided in Phase 0)
);
