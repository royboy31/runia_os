-- Runia OS: base schema (auth, roles, clients, mission timeline, provider events, email log).
-- Dates are ISO-8601 text (UTC); expiry fields are epoch milliseconds for cheap comparisons.

-- A Runia client (e.g. Perel Web Studio). Its Lemlist key is encrypted with ENC_KEY (AES-GCM).
CREATE TABLE clients (
  id                 TEXT PRIMARY KEY,
  name               TEXT NOT NULL,
  status             TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
  mission_start_date TEXT,
  lemlist_key_enc    TEXT,
  lemlist_key_last4  TEXT,
  lemlist_team_name  TEXT,
  created_at         TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

-- Everyone who logs in. A client user always belongs to exactly one client;
-- admins and setters ("commerciaux") never do. Enforced by the CHECK below.
CREATE TABLE users (
  id            TEXT PRIMARY KEY,
  email         TEXT NOT NULL UNIQUE COLLATE NOCASE,
  name          TEXT NOT NULL,
  role          TEXT NOT NULL CHECK (role IN ('admin', 'setter', 'client')),
  client_id     TEXT REFERENCES clients(id),
  password_hash TEXT,                       -- NULL until the invitation is accepted
  active        INTEGER NOT NULL DEFAULT 1,
  last_login_at TEXT,
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  CHECK ((role = 'client') = (client_id IS NOT NULL))
);
CREATE INDEX users_client ON users(client_id);

-- Login sessions. Only the SHA-256 of the cookie token is stored.
CREATE TABLE sessions (
  token_hash TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX sessions_user ON sessions(user_id);

-- One-time links: invitation (first password) and password reset. Hash only, single use.
CREATE TABLE auth_tokens (
  token_hash TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  purpose    TEXT NOT NULL CHECK (purpose IN ('invite', 'reset')),
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX auth_tokens_user ON auth_tokens(user_id, purpose);

-- Mission timeline shown on the client dashboard, ticked by an admin.
CREATE TABLE mission_steps (
  id        TEXT PRIMARY KEY,
  client_id TEXT NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  position  INTEGER NOT NULL,
  label     TEXT NOT NULL,
  done_at   TEXT,
  UNIQUE (client_id, position)
);

-- Setter profile: links a Runia OS user to their Flunter user (filled in after Phase 0).
CREATE TABLE setters (
  user_id         TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  flunter_user_id TEXT UNIQUE
);

-- Raw events read from Lemlist / Flunter. (provider, external_id) is unique so an event
-- processed twice is stored once. client_id NULL = not attributed yet ("À attribuer"):
-- such events are never shown to any client.
CREATE TABLE provider_events (
  id          TEXT PRIMARY KEY,
  provider    TEXT NOT NULL CHECK (provider IN ('lemlist', 'flunter')),
  external_id TEXT NOT NULL,
  client_id   TEXT REFERENCES clients(id),
  type        TEXT NOT NULL,
  occurred_at TEXT NOT NULL,
  payload     TEXT NOT NULL,
  received_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE (provider, external_id)
);
CREATE INDEX provider_events_client ON provider_events(client_id, occurred_at);

-- Every email Runia OS sends (Brevo), for support and debugging.
CREATE TABLE email_log (
  id                  TEXT PRIMARY KEY,
  to_email            TEXT NOT NULL,
  template            TEXT NOT NULL,
  client_id           TEXT REFERENCES clients(id),
  status              TEXT NOT NULL CHECK (status IN ('queued', 'sent', 'failed')),
  provider_message_id TEXT,
  error               TEXT,
  created_at          TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
