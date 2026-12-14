-- Flunter campaigns are linked by themselves when their name is exactly the name of one active client
-- (autoLinkCampaigns in src/lib/flunter-campaigns.ts). A choice made by an admin is never changed.
ALTER TABLE flunter_campaigns ADD COLUMN by_admin INTEGER NOT NULL DEFAULT 0;   -- 1 = an admin decided (link or no link)
ALTER TABLE flunter_campaigns ADD COLUMN linked_name TEXT;                      -- campaign name when it was linked
UPDATE flunter_campaigns SET by_admin = 1, linked_name = name WHERE client_id IS NOT NULL;
