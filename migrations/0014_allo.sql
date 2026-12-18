-- Allo: the calling tool Runia used before Flunter (until 4/12/2026). One account for Runia, read only,
-- to bring back the old call history. The key is stored encrypted like the Flunter and Lemlist keys.
CREATE TABLE allo_account (
  id           INTEGER PRIMARY KEY CHECK (id = 1),
  key_enc      TEXT NOT NULL,
  key_last4    TEXT NOT NULL,
  auth_scheme  TEXT NOT NULL DEFAULT 'Api-Key',   -- 'Api-Key' (documented) or 'raw' (older keys)
  team_name    TEXT,
  scopes       TEXT,                              -- comma-separated, from GET /me
  connected_at TEXT NOT NULL
);
