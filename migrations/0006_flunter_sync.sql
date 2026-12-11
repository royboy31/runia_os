-- Flunter sync (see src/lib/flunter-sync.ts). A call is attributed to a client when its contact's
-- email belongs to the prospects of exactly one active client; otherwise it stays in "À attribuer".
-- The contact email and the Flunter user are kept so later runs (or the admin) can finish the link
-- when the Lemlist prospect or the setter ↔ Flunter user link arrives after the call.

ALTER TABLE calls ADD COLUMN contact_email TEXT;     -- lower case
ALTER TABLE calls ADD COLUMN flunter_user_id TEXT;
ALTER TABLE calls ADD COLUMN outcome_group TEXT;     -- success, follow_up, refusal, unreachable, wrong_contact
ALTER TABLE calls ADD COLUMN summary TEXT;           -- Flunter's transcript summary, when the account has it on
ALTER TABLE calls ADD COLUMN recording_url TEXT;

CREATE INDEX calls_unattributed ON calls(client_id, contact_email) WHERE client_id IS NULL;
CREATE INDEX calls_prospect ON calls(prospect_id, called_at);
CREATE INDEX prospects_email ON prospects(lower(email));
