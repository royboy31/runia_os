-- Lemlist's own numbers per campaign (GET /api/v2/campaigns/{id}/stats, read only), so the client dashboard
-- shows the same figures as Lemlist: leads in the campaign (also the ones not contacted yet), reached, opened...
-- NULL until the campaign's stats were read once; the dashboard then falls back on the synced activity.
ALTER TABLE lemlist_campaigns ADD COLUMN leads_total INTEGER;          -- nbLeads
ALTER TABLE lemlist_campaigns ADD COLUMN leads_reached INTEGER;        -- nbLeadsReached
ALTER TABLE lemlist_campaigns ADD COLUMN leads_opened INTEGER;         -- nbLeadsOpened
ALTER TABLE lemlist_campaigns ADD COLUMN leads_interacted INTEGER;     -- nbLeadsInteracted (clicked or replied)
ALTER TABLE lemlist_campaigns ADD COLUMN leads_answered INTEGER;       -- nbLeadsAnswered
ALTER TABLE lemlist_campaigns ADD COLUMN leads_interested INTEGER;     -- nbLeadsInterested
ALTER TABLE lemlist_campaigns ADD COLUMN leads_not_interested INTEGER; -- nbLeadsNotInterested
ALTER TABLE lemlist_campaigns ADD COLUMN leads_unsubscribed INTEGER;   -- nbLeadsUnsubscribed
ALTER TABLE lemlist_campaigns ADD COLUMN messages_sent INTEGER;        -- messagesSent
ALTER TABLE lemlist_campaigns ADD COLUMN messages_bounced INTEGER;     -- messagesBounced
ALTER TABLE lemlist_campaigns ADD COLUMN stats_at TEXT;                -- when they were read
