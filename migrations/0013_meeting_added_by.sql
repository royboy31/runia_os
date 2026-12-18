-- Meetings an admin added by hand (a lead who booked by email, without a call): who added it.
-- NULL for meetings confirmed by a setter or read from a provider.
ALTER TABLE meetings ADD COLUMN added_by TEXT REFERENCES users(id) ON DELETE SET NULL;
