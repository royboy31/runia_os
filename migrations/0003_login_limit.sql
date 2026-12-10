-- Failed login attempts, to slow down password guessing (see src/lib/auth.ts).
-- key = SHA-256 of "email:<address>" or "ip:<address>": no address is stored in clear.
CREATE TABLE login_failures (
  id  INTEGER PRIMARY KEY,
  key TEXT NOT NULL,
  at  INTEGER NOT NULL      -- epoch milliseconds
);
CREATE INDEX login_failures_key ON login_failures(key, at);
