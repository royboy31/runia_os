// Flunter workspace or campaign -> client. Runia uses one Flunter workspace per client (Guillaume, 14/12), so the
// workspace link is the main one; a campaign link is for a campaign in a shared workspace and wins over it.
// Both work the same way. Linked by itself when the campaign has exactly the name of one active client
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
  workspace_name: string | null;
  /** 1 when an admin chose the link (or no link); 0 when it is automatic. */
  by_admin: number;
  calls: number;
  waiting: number;
  last_call: string | null;
}

export async function listFlunterCampaigns(db: Db): Promise<FlunterCampaign[]> {
  const { results } = await db
    .prepare(
      `SELECT f.id, f.name, f.client_id, f.by_admin, c.name AS client_name, c.status AS client_status, ws.name AS workspace_name,
              count(k.id) AS calls, count(k.id) - count(k.client_id) AS waiting, max(k.called_at) AS last_call
         FROM flunter_campaigns f
         LEFT JOIN clients c ON c.id = f.client_id
         LEFT JOIN flunter_workspaces ws ON ws.id = f.workspace_id
         LEFT JOIN calls k ON k.flunter_campaign_id = f.id AND k.source = 'flunter'
        GROUP BY f.id ORDER BY last_call DESC, f.name COLLATE NOCASE`,
    )
    .all<FlunterCampaign>();
  return results;
}

export interface FlunterWorkspace {
  id: string;
  name: string;
  is_default: number;
  client_id: string | null;
  client_name: string | null;
  client_status: string | null;
  by_admin: number;
  calls: number;
  waiting: number;
  last_call: string | null;
  last_run_at: string | null;
}

export async function listFlunterWorkspaces(db: Db): Promise<FlunterWorkspace[]> {
  const { results } = await db
    .prepare(
      `SELECT w.id, w.name, w.is_default, w.client_id, w.by_admin, w.last_run_at, c.name AS client_name, c.status AS client_status,
              count(k.id) AS calls, count(k.id) - count(k.client_id) AS waiting, max(k.called_at) AS last_call
         FROM flunter_workspaces w
         LEFT JOIN clients c ON c.id = w.client_id
         LEFT JOIN calls k ON k.flunter_workspace_id = w.id AND k.source = 'flunter'
        GROUP BY w.id ORDER BY w.is_default DESC, w.name COLLATE NOCASE`,
    )
    .all<FlunterWorkspace>();
  return results;
}

// The client a waiting call's links give it: its campaign's link, else its workspace's.
const LINKED = `
lk AS (
  SELECT k.id AS call_id, coalesce(f.client_id, w.client_id) AS client_id
    FROM calls k
    LEFT JOIN flunter_campaigns f ON f.id = k.flunter_campaign_id
    LEFT JOIN flunter_workspaces w ON w.id = k.flunter_workspace_id
   WHERE k.source = 'flunter' AND k.client_id IS NULL AND (f.client_id IS NOT NULL OR w.client_id IS NOT NULL)
)`;

/** SQL condition: the call (alias given) has a campaign or workspace link, so matching by email must not decide. */
export const HAS_LINK = (call: string) =>
  `(EXISTS (SELECT 1 FROM flunter_campaigns f WHERE f.id = ${call}.flunter_campaign_id AND f.client_id IS NOT NULL)
    OR EXISTS (SELECT 1 FROM flunter_workspaces w WHERE w.id = ${call}.flunter_workspace_id AND w.client_id IS NOT NULL))`;

// Waiting calls with a link to an active client. One row per person: same email, else same contact.
const WAITING = `
w AS (
  SELECT lk.client_id, k.contact_email AS email, k.flunter_contact_id AS contact, k.contact_label AS name
    FROM lk
    JOIN calls k ON k.id = lk.call_id
    JOIN clients c ON c.id = lk.client_id AND c.status = 'active'
   WHERE k.flunter_contact_id IS NOT NULL
)`;

// People of a linked workspace or campaign who are not prospects of the client yet. The id is built from the Flunter
// contact, so a second run or a contact without email never makes the same person twice.
export const ADD_PROSPECTS = `
WITH ${LINKED}, ${WAITING}
INSERT OR IGNORE INTO prospects (id, client_id, source, first_name, email)
SELECT 'fl-' || w.client_id || '-' || min(w.contact), w.client_id, 'flunter', max(w.name), w.email
  FROM w
 WHERE w.email IS NULL OR NOT EXISTS (SELECT 1 FROM prospects p INDEXED BY prospects_email WHERE p.client_id = w.client_id AND lower(p.email) = +w.email)
 GROUP BY w.client_id, coalesce(w.email, w.contact)`;

export const ATTRIBUTE = `
WITH ${LINKED}
UPDATE calls SET
  client_id   = x.client_id,
  by_campaign = 1,
  prospect_id = coalesce(
    (SELECT min(p.id) FROM prospects p INDEXED BY prospects_email WHERE p.client_id = x.client_id AND lower(p.email) = +calls.contact_email),
    (SELECT p.id FROM prospects p WHERE p.id = 'fl-' || x.client_id || '-' || calls.flunter_contact_id))
  FROM (SELECT lk.call_id, lk.client_id FROM lk JOIN clients c ON c.id = lk.client_id AND c.status = 'active') AS x
 WHERE x.call_id = calls.id`;

// "Demandes de mail": attributed calls whose outcome label mentions an email. Dated by the call.
// A voicemail is not an email request: calls that reached nobody are left out whatever their label.
export const EMAIL_REQUESTS = `
INSERT OR IGNORE INTO follow_ups (id, client_id, prospect_id, kind, source, external_id, reason, created_at)
SELECT lower(hex(randomblob(16))), client_id, prospect_id, 'email_request', 'flunter', 'call:' || external_id, outcome, called_at
  FROM calls
 WHERE source = 'flunter' AND client_id IS NOT NULL AND prospect_id IS NOT NULL AND lower(coalesce(outcome, '')) LIKE '%mail%'
   AND coalesce(outcome_group, '') <> 'unreachable' AND lower(outcome) NOT LIKE '%voicemail%'`;

/** Gives the waiting calls of linked workspaces and campaigns to their client. Run before the email match. */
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

/** Links a workspace to a client, or removes the link (clientId ""). Returns how many of its calls the links attribute now. */
export async function linkFlunterWorkspace(db: Db, workspaceId: string, clientId: string, byAdmin = true): Promise<number> {
  const w = await db.prepare("SELECT client_id FROM flunter_workspaces WHERE id = ?").bind(workspaceId).first<{ client_id: string | null }>();
  if (!w) throw new FlunterError("Espace de travail Flunter introuvable.", 0);
  if (clientId && !(await db.prepare("SELECT 1 FROM clients WHERE id = ? AND status = 'active'").bind(clientId).first())) {
    throw new FlunterError("Client introuvable ou archivé.", 0);
  }
  // Calls the workspace link attributed: by a link, in this workspace, and their campaign has no link of its own.
  const BY_THIS_LINK = `source = 'flunter' AND flunter_workspace_id = ?1 AND by_campaign = 1
    AND NOT EXISTS (SELECT 1 FROM flunter_campaigns f WHERE f.id = calls.flunter_campaign_id AND f.client_id IS NOT NULL)`;
  const statements = [];
  if (w.client_id !== (clientId || null)) {
    statements.push(
      db.prepare(`DELETE FROM follow_ups WHERE source = 'flunter' AND external_id IN (SELECT 'call:' || external_id FROM calls WHERE ${BY_THIS_LINK})`).bind(workspaceId),
      db.prepare("DELETE FROM follow_ups WHERE source = 'flunter' AND kind = 'callback' AND flunter_workspace_id = ?").bind(workspaceId),
      db.prepare(`UPDATE calls SET client_id = NULL, prospect_id = NULL, by_campaign = 0 WHERE ${BY_THIS_LINK}`).bind(workspaceId),
      db
        .prepare(
          `DELETE FROM prospects WHERE client_id = ? AND source = 'flunter' AND id LIKE 'fl-%'
             AND NOT EXISTS (SELECT 1 FROM calls k WHERE k.prospect_id = prospects.id)
             AND NOT EXISTS (SELECT 1 FROM meetings m WHERE m.prospect_id = prospects.id)`,
        )
        .bind(w.client_id),
    );
  }
  statements.push(
    db
      .prepare("UPDATE flunter_workspaces SET client_id = ?, by_admin = ?, linked_name = name, updated_at = ? WHERE id = ?")
      .bind(clientId || null, byAdmin ? 1 : 0, nowIso(), workspaceId),
    ...applyCampaignLinks(db),
    db.prepare(EMAIL_REQUESTS),
  );
  await db.batch(statements);
  const n = await db
    .prepare("SELECT count(*) AS n FROM calls WHERE source = 'flunter' AND flunter_workspace_id = ? AND by_campaign = 1")
    .bind(workspaceId)
    .first<{ n: number }>();
  return n?.n ?? 0;
}

/**
 * Sets the one workspace of a client (admin client page); workspaceId "" removes it. Never takes a workspace from another
 * client and never the shared default one: both stay a deliberate choice on /admin/flunter. Returns how many calls the link attributes.
 */
export async function setClientWorkspace(db: Db, clientId: string, workspaceId: string): Promise<number> {
  const { results: current } = await db.prepare("SELECT id FROM flunter_workspaces WHERE client_id = ?").bind(clientId).all<{ id: string }>();
  if (workspaceId) {
    const w = await db
      .prepare("SELECT client_id, is_default FROM flunter_workspaces WHERE id = ?")
      .bind(workspaceId)
      .first<{ client_id: string | null; is_default: number }>();
    if (!w) throw new FlunterError("Espace de travail Flunter introuvable.", 0);
    if (w.client_id && w.client_id !== clientId) throw new FlunterError("Cet espace est déjà relié à un autre client. Retire d'abord ce lien sur la page Flunter.", 0);
    if (w.is_default && w.client_id !== clientId) throw new FlunterError("L'espace par défaut est partagé : il se relie seulement sur la page Flunter.", 0);
  }
  // The new link first: if it is refused, the current one is still there.
  const n = workspaceId ? await linkFlunterWorkspace(db, workspaceId, clientId) : 0;
  for (const c of current) if (c.id !== workspaceId) await linkFlunterWorkspace(db, c.id, "");
  return n;
}

const sameName = (s: string) => foldText(s).trim().replace(/\s+/g, " ");
/** Links made per sync run (each one takes several D1 queries; Workers Free limits queries per run). */
const MAX_AUTO_LINKS = 3;

type Linkable = { id: string; name: string; client_id: string | null; linked_name: string | null };

async function autoLink(
  db: Db,
  items: Linkable[],
  clients: { id: string; name: string }[],
  link: (id: string, clientId: string, byAdmin: boolean) => Promise<number>,
  budget: number,
): Promise<number> {
  let linked = 0;
  for (const c of items) {
    if (c.client_id) {
      // Removed "as if by an admin": it stays unlinked until an admin decides.
      if (sameName(c.name) !== sameName(c.linked_name ?? "")) await link(c.id, "", true);
      continue;
    }
    const matches = clients.filter((x) => sameName(x.name) === sameName(c.name));
    if (matches.length !== 1 || linked >= budget) continue;
    await link(c.id, matches[0].id, false);
    linked++;
  }
  return linked;
}

/**
 * Links each workspace, then each campaign, that no admin decided on to the active client with exactly the same name
 * (case, accents and extra spaces ignored). Two active clients with that name: no link. One renamed after its automatic
 * link may now be for someone else: the link is removed and left to an admin. Returns the number of links made.
 */
export async function autoLinkCampaigns(db: Db): Promise<number> {
  const { results: workspaces } = await db
    .prepare("SELECT id, name, client_id, linked_name FROM flunter_workspaces WHERE by_admin = 0 AND is_default = 0")
    .all<Linkable>();
  const { results: campaigns } = await db.prepare("SELECT id, name, client_id, linked_name FROM flunter_campaigns WHERE by_admin = 0").all<Linkable>();
  if (!workspaces.length && !campaigns.length) return 0;
  const { results: clients } = await db.prepare("SELECT id, name FROM clients WHERE status = 'active'").all<{ id: string; name: string }>();
  let linked = await autoLink(db, workspaces, clients, (id, client, byAdmin) => linkFlunterWorkspace(db, id, client, byAdmin), MAX_AUTO_LINKS);
  linked += await autoLink(db, campaigns, clients, (id, client, byAdmin) => linkFlunterCampaign(db, id, client, byAdmin), MAX_AUTO_LINKS - linked);
  return linked;
}
