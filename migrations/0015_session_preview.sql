-- "Voir le tableau de bord": an admin's session can preview one client space and one setter space,
-- read only. Kept on the admin's own session (server side), so it ends with that session or by hand.
ALTER TABLE sessions ADD COLUMN preview_client_id TEXT REFERENCES clients(id) ON DELETE SET NULL;
ALTER TABLE sessions ADD COLUMN preview_setter_id TEXT REFERENCES users(id) ON DELETE SET NULL;
