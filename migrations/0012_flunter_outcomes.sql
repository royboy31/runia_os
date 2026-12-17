-- Cleans up what the Flunter sync stored before voicemails and built-in outcome codes were handled.
-- Data only, no schema change: run it AFTER the code is live, or the old code puts the rows back.

-- 1) Voicemails ("enum.call.outcome.WENT_TO_VOICEMAIL") were taken for email requests because of "mail".
DELETE FROM follow_ups
 WHERE source = 'flunter' AND kind = 'email_request'
   AND external_id IN (SELECT 'call:' || external_id FROM calls
                        WHERE source = 'flunter' AND (outcome_group = 'unreachable' OR lower(outcome) LIKE '%voicemail%'));

-- 2) Built-in outcome codes -> French names (same list as BUILT_IN_OUTCOME_FR in src/lib/flunter.ts).
CREATE TABLE _outcome_fr (code TEXT PRIMARY KEY, label TEXT NOT NULL);
INSERT INTO _outcome_fr (code, label) VALUES
  ('enum.call.outcome.MEETING_BOOKED', 'Rendez-vous pris'),
  ('enum.call.outcome.CALL_BACK_LATER', 'Rappeler plus tard'),
  ('enum.call.outcome.SEND_MAIL_INFO', 'Envoyer des infos par mail'),
  ('enum.call.outcome.NOT_INTERESTED', 'Pas intéressé'),
  ('enum.call.outcome.ALREADY_EQUIPPED', 'Déjà équipé'),
  ('enum.call.outcome.HANG_UP', 'A raccroché'),
  ('enum.call.outcome.NO_ANSWER', 'Pas de réponse'),
  ('enum.call.outcome.WENT_TO_VOICEMAIL', 'Messagerie vocale'),
  ('enum.call.outcome.BAD_NUMBER', 'Mauvais numéro'),
  ('enum.call.outcome.WRONG_PERSON', 'Mauvaise personne'),
  ('enum.call.outcome.LEFT_COMPANY', 'A quitté l''entreprise'),
  ('enum.call.outcome.TO_FILL', 'À compléter');
UPDATE calls SET outcome = (SELECT label FROM _outcome_fr WHERE code = calls.outcome)
 WHERE source = 'flunter' AND outcome IN (SELECT code FROM _outcome_fr);
UPDATE follow_ups SET reason = (SELECT label FROM _outcome_fr WHERE code = follow_ups.reason)
 WHERE source = 'flunter' AND kind = 'email_request' AND reason IN (SELECT code FROM _outcome_fr);
DROP TABLE _outcome_fr;
