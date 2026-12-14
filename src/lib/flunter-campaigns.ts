// Flunter campaign -> client. Linked by itself when the campaign has exactly the name of one active client
// (autoLinkCampaigns, at each sync), otherwise by an admin on /admin/flunter. Runia uses one Flunter campaign per
// client, so a linked campaign says with certainty whose call it is, even when the contact's email is
// missing, unknown in Lemlist or known for several clients. A name that only looks similar is never linked.
//
// A linked campaign decides for all its calls that have no client yet. Calls already attributed (by email
// or by hand) are left alone. Changing or removing a link takes back only the calls it had attributed.

import type { Db } from "./db.ts";
import { nowIso } from "./db.ts";
import { FlunterError } from "./flunter.ts";
import { foldText } from "./prospects.ts";

export interface FlunterCampaign {
  id: string;
  name: string;
  client_id: string | null;
  client_name: string | null;
  client_status: string | null;
  /** 1 when an admin chose the link (or no link); 0 when it is automatic. */
  by_admin: number;
  calls: number;
  waiting: number;
  last_call: string | null;
}

export async function listFlunterCampaigns(db: Db): Promise<FlunterCampaign[]> {
  const { results } = await db
    .prepare(
      `SELECT f.id, f.name, f.client_id, f.by_admin, c.name AS client_name, c.status AS client_status,
              count(k.id) AS calls, count(k.id) - count(k.client_id) AS waiting, max(k.called_at) AS last_call
         FROM flunter_campaigns f
         LEFT JOIN clients c ON c.id = f.client_id
         LEFT JOIN calls k ON k.flunter_campaign_id = f.id AND k.source = 'flunter'
        GROUP BY f.id ORDER BY last_call DESC, f.name COLLATE NOCASE`,
    )
    .all<FlunterCampaign>();
  return results;
}

// Waiting calls of campaigns linked to an active client. One row per person: same email, else same contact.
const WAITING = `
w AS (
  SELECT f.client_id, k.contact_email AS email, k.flunter_contact_id AS contact, k.contact_label AS name
    FROM calls k
    JOIN flunter_campaigns f ON f.id = k.flunter_campaign_id
    JOIN clients c ON c.id = f.client_id AND c.status = 'active'
   WHERE k.source = 'flunter' AND k.client_id IS NULL AND k.flunter_contact_id IS NOT NULL
)`;

// People of a linked campaign who are not prospects of the client yet. The id is built from the Flunter
// contact, so a second run or a contact without email never makes the same person twice.
export const ADD_PROSPECTS = `
WITH ${WAITING}
INSERT OR IGNORE INTO prospects (id, client_id, source, first_name, email)
SELECT 'fl-' || w.client_id || '-' || min(w.contact), w.client_id, 'flunter', max(w.name), w.email
  FROM w
 WHERE w.email IS NULL OR NOT EXISTS (SELECT 1 FROM prospects p INDEXED BY prospects_email WHERE p.client_id = w.client_id AND lower(p.email) = +w.email)
 GROUP BY w.client_id, coalesce(w.email, w.contact)`;

export const ATTRIBUTE = `
UPDATE calls SET
  client_id   = f.client_id,
  by_campaign = 1,
  prospect_id = coalesce(
    (SELECT min(p.id) FROM prospects p INDEXED BY prospects_email WHERE p.client_id = f.client_id AND lower(p.email) = +calls.contact_email),
    (SELECT p.id FROM prospects p WHERE p.id = 'fl-' || f.client_id || '-' || calls.flunter_contact_id))
  FROM flunter_campaigns f JOIN clients c ON c.id = f.client_id AND c.status = 'active'
 WHERE f.id = calls.flunter_campaign_id AND calls.source = 'flunter' AND calls.client_id IS NULL`;

// "Demandes de mail": attributed calls whose outcome label mentions an email. Dated by the call.
export const EMAIL_REQUESTS = `
INSERT OR IGNORE INTO follow_ups (id, client_id, prospect_id, kind, source, external_id, reason, created_at)
SELECT lower(hex(randomblob(16))), client_id, prospect_id, 'email_request', 'flunter', 'call:' || external_id, outcome, called_at
  FROM calls
 WHERE source = 'flunter' AND client_id IS NOT NULL AND prospect_id IS NOT NULL AND lower(coalesce(outcome, '')) LIKE '%mail%'`;

/** Gives the waiting calls of linked campaigns to their client. Run before the email match. */
export const applyCampaignLinks = (db: Db) => [db.prepare(ADD_PROSPECTS), db.prepare(ATTRIBUTE)];

/** Links a campaign to a client, or removes the link (clientId ""). Returns how many calls it attributes now. */
export async function linkFlunterCampaign(db: Db, campaignId: string, clientId: string, byAdmin = true): Promise<number> {
  const f = await db.prepare("SELECT client_id FROM flunter_campaigns WHERE id = ?").bind(campaignId).first<{ client_id: string | null }>();
  if (!f) throw new FlunterError("Campagne Flunter introuvable.", 0);
  if (clientId && !(await db.prepare("SELECT 1 FROM clients WHERE id = ? AND status = 'active'").bind(clientId).first())) {
    throw new FlunterError("Client introuvable ou archivé.", 0);
  }
  const statements = [];
  if (f.client_id !== (clientId || null)) {
    statements.push(
      db
        .prepare(
          `DELETE FROM follow_ups WHERE source = 'flunter' AND external_id IN
             (SELECT 'call:' || external_id FROM calls WHERE source = 'flunter' AND flunter_campaign_id = ? AND by_campaign = 1)`,
        )
        .bind(campaignId),
      db.prepare("UPDATE calls SET client_id = NULL, prospect_id = NULL, by_campaign = 0 WHERE source = 'flunter' AND flunter_campaign_id = ? AND by_campaign = 1").bind(campaignId),
      // People who were only there because of this link. Anyone with a meeting or another call stays.
      db
        .prepare(
          `DELETE FROM prospects WHERE client_id = ? AND source = 'flunter' AND id LIKE 'fl-%'
             AND NOT EXISTS (SELECT 1 FROM calls k WHERE k.prospect_id = prospects.id)
             AND NOT EXISTS (SELECT 1 FROM meetings m WHERE m.prospect_id = prospects.id)`,
        )
        .bind(f.client_id),
    );
  }
  statements.push(
    db
      .prepare("UPDATE flunter_campaigns SET client_id = ?, by_admin = ?, linked_name = name, updated_at = ? WHERE id = ?")
      .bind(clientId || null, byAdmin ? 1 : 0, nowIso(), campaignId),
    ...applyCampaignLinks(db),
    db.prepare(EMAIL_REQUESTS),
  );
  await db.batch(statements);
  const n = await db.prepare("SELECT count(*) AS n FROM calls WHERE flunter_campaign_id = ? AND by_campaign = 1").bind(campaignId).first<{ n: number }>();
  return n?.n ?? 0;
}

const sameName = (s: string) => foldText(s).trim().replace(/\s+/g, " ");
/** Links made per sync run (each one takes several D1 queries; Workers Free limits queries per run). */
const MAX_AUTO_LINKS = 3;

/**
 * Links each campaign that no admin decided on to the active client with exactly the same name (case, accents and
 * extra spaces ignored). Two active clients with that name: no link. A campaign renamed after its automatic link may
 * now be for someone else: the link is removed and left to an admin. Returns the number of links made.
 */
export async function autoLinkCampaigns(db: Db): Promise<number> {
  const { results: campaigns } = await db
    .prepare("SELECT id, name, client_id, linked_name FROM flunter_campaigns WHERE by_admin = 0")
    .all<{ id: string; name: string; client_id: string | null; linked_name: string | null }>();
  if (!campaigns.length) return 0;
  const { results: clients } = await db.prepare("SELECT id, name FROM clients WHERE status = 'active'").all<{ id: string; name: string }>();
  let linked = 0;
  for (const c of campaigns) {
    if (c.client_id) {
      if (sameName(c.name) !== sameName(c.linked_name ?? "")) await linkFlunterCampaign(db, c.id, "");
      continue;
    }
    const matches = clients.filter((x) => sameName(x.name) === sameName(c.name));
    if (matches.length !== 1 || linked >= MAX_AUTO_LINKS) continue;
    await linkFlunterCampaign(db, c.id, matches[0].id, false);
    linked++;
  }
  return linked;
}
