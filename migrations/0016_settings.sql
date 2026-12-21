-- Platform settings an admin can change (one row per key). First use: the leaderboard points rule
-- (src/lib/team.ts). A missing key means the default in the code.
CREATE TABLE settings (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
