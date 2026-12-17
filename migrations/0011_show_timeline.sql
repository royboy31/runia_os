-- Mission timeline on the client dashboard: shown for new clients, hidden by an admin once a client
-- runs several campaigns (call of 16/12).
ALTER TABLE clients ADD COLUMN show_timeline INTEGER NOT NULL DEFAULT 1 CHECK (show_timeline IN (0, 1));
