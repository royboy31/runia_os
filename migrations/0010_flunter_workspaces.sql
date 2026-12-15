-- Flunter workspaces: Runia uses one workspace per client (Guillaume, 14/12). The Flunter API answers for one
-- workspace at a time (query parameter workspaceUuid, default workspace when omitted), so the sync reads each
-- workspace in turn, with its own date cursor. A workspace linked to a client gives that client all its calls and
-- callbacks (src/lib/flunter-campaigns.ts); a campaign link still wins over it.
CREATE TABLE flunter_workspaces (
  id          TEXT PRIMARY KEY,                                  -- Flunter workspace uuid
  name        TEXT NOT NULL,
  is_default  INTEGER NOT NULL DEFAULT 0,                        -- the organisation's default workspace
  client_id   TEXT REFERENCES clients(id) ON DELETE SET NULL,    -- NULL = not linked
  by_admin    INTEGER NOT NULL DEFAULT 0,                        -- 1 = an admin decided (link or no link)
  linked_name TEXT,                                              -- workspace name when it was linked
  cursor      TEXT,                                              -- YYYY-MM-DD: calls read up to this day
  last_run_at TEXT,                                              -- last time its calls were read to the end
  updated_at  TEXT NOT NULL
);

ALTER TABLE calls ADD COLUMN flunter_workspace_id TEXT;
CREATE INDEX calls_flunter_workspace ON calls(flunter_workspace_id);
ALTER TABLE flunter_campaigns ADD COLUMN workspace_id TEXT;
-- Callbacks given to a client by a workspace link (removed again if the link changes).
ALTER TABLE follow_ups ADD COLUMN flunter_workspace_id TEXT;
