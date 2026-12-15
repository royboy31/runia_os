// Copies each client's Lemlist activity into D1 (read only on the Lemlist side).
// Runs from the cron trigger (src/worker.ts) and from the admin's "Synchroniser" button.
//
// The Lemlist feed is newest first. Per client we keep:
//   watermark       = date of the newest activity we know we have everything up to;
//   backfill_offset = during the first sync, where to continue reading older pages.
// Each run reads the top of the feed until it reaches the watermark (new activity), then
// continues the backfill if one is in progress. New activity pushes older items further down,
// so a backfill that resumes at a stored offset can re-read a few items, never skip one;
// re-read items are ignored because (client_id, external_id) is unique.
//
// Workers Free allows 50 subrequests and 50 D1 queries per run: MAX_PAGES_PER_RUN (shared by all
// clients in one cron run) keeps each run well under both.
// The first sync of a big account therefore takes a few runs. Raise it on Workers Paid.

import type { Db } from "./db.ts";
import { nowIso } from "./db.ts";
import { decryptSecret } from "./crypto.ts";
import {
  ACTIVITY_PAGE_SIZE,
  ACTIVITY_TYPES,
  CAMPAIGN_PAGE_SIZE,
  fetchActivities,
  fetchCampaigns,
  LemlistError,
  type LemlistActivity,
  type LemlistCampaign,
} from "./lemlist.ts";

export const MAX_PAGES_PER_RUN = 10;

export interface SyncState {
  watermark: string | null;
  backfill_offset: number | null;
  last_run_at: string | null;
  last_ok_at: string | null;
  last_error: string | null;
}

export interface ClientSyncResult {
  requests: number;
  stored: number;
  backfillDone: boolean;
  error?: string;
}

export async function getSyncState(db: Db, clientId: string): Promise<SyncState | null> {
  return db.prepare("SELECT watermark, backfill_offset, last_run_at, last_ok_at, last_error FROM lemlist_sync WHERE client_id = ?").bind(clientId).first<SyncState>();
}

const UPSERT_CAMPAIGNS = `
INSERT INTO lemlist_campaigns (client_id, id, name, status, updated_at)
SELECT ?1, json_extract(value, '$.id'), json_extract(value, '$.name'), json_extract(value, '$.status'), ?3
  FROM json_each(?2) WHERE true
ON CONFLICT (client_id, id) DO UPDATE SET name = excluded.name, status = excluded.status, updated_at = excluded.updated_at`;

const UPSERT_PROSPECTS = `
INSERT INTO prospects (id, client_id, source, lemlist_lead_id, first_name, last_name, email, company, phone, job_title)
SELECT lower(hex(randomblob(16))), ?1, 'lemlist', json_extract(value, '$.leadId'), json_extract(value, '$.firstName'),
       json_extract(value, '$.lastName'), json_extract(value, '$.email'), json_extract(value, '$.company'),
       json_extract(value, '$.phone'), json_extract(value, '$.jobTitle')
  FROM json_each(?2) WHERE true
ON CONFLICT (client_id, lemlist_lead_id) DO UPDATE SET
  first_name = coalesce(excluded.first_name, prospects.first_name),
  last_name  = coalesce(excluded.last_name, prospects.last_name),
  email      = coalesce(excluded.email, prospects.email),
  company    = coalesce(excluded.company, prospects.company),
  phone      = coalesce(excluded.phone, prospects.phone),
  job_title  = coalesce(excluded.job_title, prospects.job_title),
  updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`;

const INSERT_EVENTS = `
INSERT OR IGNORE INTO email_events (id, client_id, prospect_id, campaign_id, external_id, type, step, occurred_at)
SELECT lower(hex(randomblob(16))), ?1, p.id, json_extract(j.value, '$.campaignId'), json_extract(j.value, '$.id'),
       json_extract(j.value, '$.type'), json_extract(j.value, '$.step'), json_extract(j.value, '$.at')
  FROM json_each(?2) AS j
  LEFT JOIN prospects p ON p.client_id = ?1 AND p.lemlist_lead_id = json_extract(j.value, '$.leadId')`;

const clean = (s: string | undefined) => (s && s.trim() ? s.trim().slice(0, 200) : null);

/** Keeps only what reporting needs from a page of activities (no email content). */
export function normalizeActivities(activities: LemlistActivity[]) {
  const prospects = new Map<string, Record<string, string | null>>();
  const events: { id: string; leadId: string | null; campaignId: string | null; type: string; step: number | null; at: string }[] = [];
  for (const a of activities) {
    const type = ACTIVITY_TYPES[a.type];
    if (!type || !a._id || !a.createdAt) continue;
    if (a.bot && (type === "opened" || type === "clicked")) continue; // opens and clicks by mail scanners
    if (a.leadId && !prospects.has(a.leadId)) {
      prospects.set(a.leadId, {
        leadId: a.leadId,
        firstName: clean(a.leadFirstName ?? a.firstName),
        lastName: clean(a.leadLastName ?? a.lastName),
        email: clean(a.leadEmail ?? a.email),
        company: clean(a.leadCompanyName ?? a.companyName),
        phone: clean(a.leadPhone ?? a.phone),
        jobTitle: clean(a.jobTitle),
      });
    }
    events.push({ id: a._id, leadId: a.leadId ?? null, campaignId: a.campaignId ?? null, type, step: a.sequenceStep ?? null, at: a.createdAt });
  }
  return { prospects: [...prospects.values()], events };
}

async function storeActivities(db: Db, clientId: string, activities: LemlistActivity[]): Promise<number> {
  const { prospects, events } = normalizeActivities(activities);
  if (!events.length) return 0;
  const results = (await db.batch([
    db.prepare(UPSERT_PROSPECTS).bind(clientId, JSON.stringify(prospects)),
    db.prepare(INSERT_EVENTS).bind(clientId, JSON.stringify(events)),
  ])) as { meta?: { changes?: number } }[];
  return results[1]?.meta?.changes ?? 0;
}

/** One sync run for one client. Never throws for Lemlist errors: they are recorded on the state. */
export async function syncLemlistClient(
  db: Db,
  clientId: string,
  apiKey: string,
  opts: { fetchFn?: typeof fetch; maxRequests?: number } = {},
): Promise<ClientSyncResult> {
  const fetchFn = opts.fetchFn ?? fetch;
  const max = opts.maxRequests ?? MAX_PAGES_PER_RUN;
  const state = await getSyncState(db, clientId);
  let watermark = state?.watermark ?? null;
  let backfill = state?.backfill_offset ?? null;
  if (watermark === null && backfill === null) backfill = 0; // first sync
  let requests = 0;
  let stored = 0;
  let error: string | undefined;

  try {
    // Every campaign, not only the running ones: the client dashboard shows them all.
    const campaigns: LemlistCampaign[] = [];
    for (let offset = 0; requests < max - 1; offset += CAMPAIGN_PAGE_SIZE) {
      const page = await fetchCampaigns(apiKey, offset, fetchFn);
      requests++;
      campaigns.push(...page);
      if (page.length < CAMPAIGN_PAGE_SIZE) break;
    }
    await db
      .prepare(UPSERT_CAMPAIGNS)
      .bind(clientId, JSON.stringify(campaigns.map((c) => ({ id: c._id, name: c.name || "Sans nom", status: c.status ?? null }))), nowIso())
      .run();

    // 1) New activity at the top of the feed.
    if (watermark !== null) {
      let offset = 0;
      let newest = watermark;
      let reached = false;
      while (requests < max) {
        const page = await fetchActivities(apiKey, offset, fetchFn);
        requests++;
        stored += await storeActivities(db, clientId, page);
        for (const a of page) if (a.createdAt > newest) newest = a.createdAt;
        if (page.length < ACTIVITY_PAGE_SIZE || page.some((a) => a.createdAt <= watermark!)) {
          reached = true;
          break;
        }
        offset += ACTIVITY_PAGE_SIZE;
      }
      if (reached) watermark = newest; // otherwise the next run reads the top again
    }

    // 2) First sync: older pages.
    while (backfill !== null && requests < max) {
      const page = await fetchActivities(apiKey, backfill, fetchFn);
      requests++;
      if (backfill === 0 && watermark === null && page.length) watermark = page[0].createdAt;
      stored += await storeActivities(db, clientId, page);
      backfill = page.length < ACTIVITY_PAGE_SIZE ? null : backfill + ACTIVITY_PAGE_SIZE;
    }
  } catch (e) {
    if (!(e instanceof LemlistError)) throw e;
    error = e.message;
  }

  const now = nowIso();
  await db
    .prepare(
      `INSERT INTO lemlist_sync (client_id, watermark, backfill_offset, last_run_at, last_ok_at, last_error) VALUES (?1, ?2, ?3, ?4, ?5, ?6)
       ON CONFLICT (client_id) DO UPDATE SET watermark = ?2, backfill_offset = ?3, last_run_at = ?4,
         last_ok_at = coalesce(?5, lemlist_sync.last_ok_at), last_error = ?6`,
    )
    .bind(clientId, watermark, backfill, now, error ? null : now, error ?? null)
    .run();
  return { requests, stored, backfillDone: backfill === null, error };
}

/** Syncs every active client that has a Lemlist key, least recently synced first, within one budget. */
export async function syncAllLemlist(db: Db, encKey: string, opts: { fetchFn?: typeof fetch; maxRequests?: number } = {}) {
  let budget = opts.maxRequests ?? MAX_PAGES_PER_RUN;
  const { results } = await db
    .prepare(
      `SELECT c.id, c.lemlist_key_enc FROM clients c LEFT JOIN lemlist_sync s ON s.client_id = c.id
        WHERE c.status = 'active' AND c.lemlist_key_enc IS NOT NULL
        ORDER BY s.last_run_at IS NOT NULL, s.last_run_at`,
    )
    .all<{ id: string; lemlist_key_enc: string }>();
  const out: Record<string, ClientSyncResult> = {};
  for (const c of results) {
    if (budget < 2) break;
    const key = await decryptSecret(encKey, c.lemlist_key_enc);
    const r = await syncLemlistClient(db, c.id, key, { fetchFn: opts.fetchFn, maxRequests: Math.min(budget, MAX_PAGES_PER_RUN) });
    budget -= r.requests;
    out[c.id] = r;
  }
  return out;
}

/** Admin button "Synchroniser maintenant" for one client. */
export async function syncClientNow(db: Db, encKey: string, clientId: string, fetchFn?: typeof fetch): Promise<ClientSyncResult | null> {
  const row = await db.prepare("SELECT lemlist_key_enc FROM clients WHERE id = ? AND status = 'active'").bind(clientId).first<{ lemlist_key_enc: string | null }>();
  if (!row?.lemlist_key_enc) return null;
  return syncLemlistClient(db, clientId, await decryptSecret(encKey, row.lemlist_key_enc), { fetchFn });
}

/** What has been copied from Lemlist for a client (admin page). */
export async function lemlistSummary(db: Db, clientId: string) {
  const row = await db
    .prepare(
      `SELECT (SELECT count(*) FROM lemlist_campaigns WHERE client_id = ?1 AND id NOT LIKE 'demo-%') AS campaigns,
              (SELECT count(*) FROM prospects WHERE client_id = ?1 AND source = 'lemlist') AS prospects,
              (SELECT count(*) FROM email_events e JOIN prospects p ON p.id = e.prospect_id WHERE e.client_id = ?1 AND p.source = 'lemlist') AS events`,
    )
    .bind(clientId)
    .first<{ campaigns: number; prospects: number; events: number }>();
  return { campaigns: row?.campaigns ?? 0, prospects: row?.prospects ?? 0, events: row?.events ?? 0, state: await getSyncState(db, clientId) };
}
