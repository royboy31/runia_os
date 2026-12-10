-- Runia OS: prospects, Lemlist email activity, calls, meetings and follow-ups.
-- Replaces the generic provider_events table from 0001 (never used) with one table per kind
-- of data, so pages can count and filter with plain SQL.
-- Every row that a client can see carries client_id. A call with client_id NULL is
-- "À attribuer": it is never shown to any client until an admin attributes it.
-- source = 'demo' marks fictitious data generated on preview (see src/lib/demo.ts).

DROP TABLE provider_events;

-- Lemlist campaigns of a client (names for filters). id = Lemlist campaign _id.
CREATE TABLE lemlist_campaigns (
  client_id  TEXT NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  id         TEXT NOT NULL,
  name       TEXT NOT NULL,
  status     TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (client_id, id)
);

-- A person contacted for a client (from Lemlist, Flunter or demo data).
CREATE TABLE prospects (
  id              TEXT PRIMARY KEY,
  client_id       TEXT NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  source          TEXT NOT NULL CHECK (source IN ('lemlist', 'flunter', 'demo')),
  lemlist_lead_id TEXT,
  first_name      TEXT,
  last_name       TEXT,
  email           TEXT,
  company         TEXT,
  phone           TEXT,
  job_title       TEXT,
  -- Set by a setter who removes an "intéressé" lead from À traiter without booking.
  dismissed_at    TEXT,
  created_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE (client_id, lemlist_lead_id)
);
CREATE INDEX prospects_client ON prospects(client_id);

-- Email activity read from Lemlist. (client_id, external_id) is unique: an activity read
-- twice is stored once. Only what reporting needs is kept (no email content).
CREATE TABLE email_events (
  id          TEXT PRIMARY KEY,
  client_id   TEXT NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  prospect_id TEXT REFERENCES prospects(id) ON DELETE CASCADE,
  campaign_id TEXT,
  external_id TEXT NOT NULL,
  type        TEXT NOT NULL CHECK (type IN ('sent', 'opened', 'clicked', 'replied', 'bounced', 'interested', 'not_interested', 'unsubscribed')),
  step        INTEGER,
  occurred_at TEXT NOT NULL,
  UNIQUE (client_id, external_id)
);
CREATE INDEX email_events_client ON email_events(client_id, occurred_at);
CREATE INDEX email_events_prospect ON email_events(prospect_id);

-- Phone calls (Flunter, after Phase 0; demo data until then).
CREATE TABLE calls (
  id             TEXT PRIMARY KEY,
  client_id      TEXT REFERENCES clients(id) ON DELETE CASCADE,   -- NULL = À attribuer
  prospect_id    TEXT REFERENCES prospects(id) ON DELETE CASCADE,
  setter_user_id TEXT REFERENCES users(id),
  source         TEXT NOT NULL CHECK (source IN ('flunter', 'demo')),
  external_id    TEXT NOT NULL,
  campaign_label TEXT,
  contact_label  TEXT,          -- what Flunter tells us about the person, for À attribuer
  called_at      TEXT NOT NULL,
  answered       INTEGER NOT NULL DEFAULT 0,
  duration_s     INTEGER NOT NULL DEFAULT 0,
  outcome        TEXT,
  UNIQUE (source, external_id)
);
CREATE INDEX calls_client ON calls(client_id, called_at);
CREATE INDEX calls_setter ON calls(setter_user_id, called_at);

-- A booked meeting. Qualification and attendance are two separate fields set by the client:
-- Runia is paid on meetings that are qualified AND attended, and an unknown attendance is
-- never a no-show.
CREATE TABLE meetings (
  id                   TEXT PRIMARY KEY,
  client_id            TEXT NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  prospect_id          TEXT NOT NULL REFERENCES prospects(id) ON DELETE CASCADE,
  setter_user_id       TEXT REFERENCES users(id),
  source               TEXT NOT NULL CHECK (source IN ('manual', 'flunter', 'demo')),
  external_id          TEXT,
  call_at              TEXT,                 -- the call that produced the meeting
  meeting_at           TEXT NOT NULL,        -- UTC
  timezone             TEXT NOT NULL DEFAULT 'Europe/Brussels',
  status               TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'moved', 'cancelled')),
  qualification        TEXT CHECK (qualification IN ('qualified', 'not_qualified')),
  qualification_reason TEXT,
  attendance           TEXT CHECK (attendance IN ('attended', 'no_show')),
  client_note          TEXT,
  call_summary         TEXT,
  recording_url        TEXT,
  created_at           TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at           TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  CHECK (qualification IS NOT 'not_qualified' OR length(trim(coalesce(qualification_reason, ''))) > 0),
  UNIQUE (source, external_id),
  -- The same meeting confirmed twice (double click, two setters) is stored once.
  UNIQUE (client_id, prospect_id, meeting_at)
);
CREATE INDEX meetings_client ON meetings(client_id, meeting_at);
CREATE INDEX meetings_setter ON meetings(setter_user_id, created_at);

-- "À recontacter" (callback) and "Demandes de mail" (email_request) lists.
CREATE TABLE follow_ups (
  id          TEXT PRIMARY KEY,
  client_id   TEXT NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  prospect_id TEXT NOT NULL REFERENCES prospects(id) ON DELETE CASCADE,
  kind        TEXT NOT NULL CHECK (kind IN ('callback', 'email_request')),
  source      TEXT NOT NULL CHECK (source IN ('flunter', 'manual', 'demo')),
  external_id TEXT,
  due_date    TEXT,          -- YYYY-MM-DD, for callbacks
  reason      TEXT,
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE (source, external_id)
);
CREATE INDEX follow_ups_client ON follow_ups(client_id, kind);

-- Lemlist sync progress per client (see src/lib/lemlist-sync.ts).
CREATE TABLE lemlist_sync (
  client_id       TEXT PRIMARY KEY REFERENCES clients(id) ON DELETE CASCADE,
  watermark       TEXT,      -- newest activity date fully synced from the top of the feed
  backfill_offset INTEGER,   -- first sync still in progress: next offset to read; NULL when done
  last_run_at     TEXT,
  last_ok_at      TEXT,
  last_error      TEXT
);

-- Monthly goal (in meetings) set by an admin for each setter, shown on the leaderboard.
ALTER TABLE setters ADD COLUMN monthly_goal INTEGER;
