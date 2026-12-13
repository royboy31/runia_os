-- Flunter campaigns linked to a client by an admin (see src/lib/flunter-campaigns.ts): every call of a
-- linked campaign belongs to that client. The list is filled by the Flunter sync from the calls it reads.
CREATE TABLE flunter_campaigns (
  id         TEXT PRIMARY KEY,                                  -- Flunter campaign uuid
  name       TEXT NOT NULL,
  client_id  TEXT REFERENCES clients(id) ON DELETE SET NULL,    -- NULL = not linked
  updated_at TEXT NOT NULL
);

ALTER TABLE calls ADD COLUMN flunter_campaign_id TEXT;
ALTER TABLE calls ADD COLUMN flunter_contact_id TEXT;
-- 1 when the client came from the campaign link: only these calls move when the link changes.
ALTER TABLE calls ADD COLUMN by_campaign INTEGER NOT NULL DEFAULT 0;
CREATE INDEX calls_flunter_campaign ON calls(flunter_campaign_id);

-- Read the last 90 days again once, to fill the new columns on calls already stored.
UPDATE flunter_account SET cursor = NULL;
