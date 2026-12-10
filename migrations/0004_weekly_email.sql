-- One row per client and week once the weekly email went out, so a retried cron never sends twice.
CREATE TABLE weekly_emails (
  client_id  TEXT NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  week       TEXT NOT NULL,               -- Monday of the reported week, YYYY-MM-DD (Brussels)
  recipients INTEGER NOT NULL,
  sent_at    TEXT NOT NULL,
  PRIMARY KEY (client_id, week)
);
