-- Guillaume's feedback of 24/12/2026 (nos. 19, 22, 23).

-- No. 19: a short note the setter can add when confirming a meeting. The client reads it, so it still
-- sees something when Flunter has no call summary (a lead who booked by email, for example).
ALTER TABLE meetings ADD COLUMN setter_note TEXT;

-- No. 23: result of the confirmation call made the day before the meeting. Setters and admins only.
ALTER TABLE meetings ADD COLUMN confirmation TEXT CHECK (confirmation IN ('confirmed', 'unreachable', 'to_move'));
ALTER TABLE meetings ADD COLUMN confirmation_at TEXT;

-- No. 22: the Flunter user a callback (task) is assigned to, for the setter's « Mes rappels ».
ALTER TABLE follow_ups ADD COLUMN flunter_user_id TEXT;
