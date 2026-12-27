// Copies Runia's Flunter calls and open callbacks into D1 (read only on the Flunter side).
// Runs from the cron trigger (src/worker.ts, at :15 and :45) and from the admin's button on /admin/flunter.
//
// Workspaces: Runia has one Flunter account with one workspace per client. The API answers for one workspace at a
// time (workspaceUuid; the default workspace when omitted), so each run lists the workspaces and reads them in turn,
// least recently finished first, each from its own date cursor, until the request budget is used.
//
// Attribution first: a call does not say which client it was for. When its Flunter workspace or campaign is linked to a
// client (same name, or by an admin: src/lib/flunter-campaigns.ts), the call is that client's. Otherwise a call belongs to a client when its contact's email is the email of a prospect of exactly one
// active client (from Lemlist). No email, no match or several clients: client_id stays NULL and the call
// waits in "À attribuer". Each run retries those calls, so a call is attributed as soon as the matching
// Lemlist prospect is synced; an admin can also attribute it by hand. A client is never guessed.
//
// Calls: read oldest first from a date cursor (first sync: FIRST_SYNC_DAYS back), re-reading the day
// before the cursor so late outcomes and summaries are picked up. Stored once per call (unique
// (source, external_id)); a re-read updates the outcome but never an attribution already made.
// Callbacks: Flunter tasks still open (to do or overdue) -> "À recontacter" of the matched client.
// Email requests: calls whose outcome label mentions "mail" -> "Demandes de mail".
// Meetings: Flunter has no meetings endpoint and no meeting date. A call with a "success" outcome puts
// the prospect in the setters' "À traiter" list, where the setter confirms the date (src/lib/meetings.ts).

import type { Db } from "./db.ts";
import { nowIso } from "./db.ts";
import { decryptSecret } from "./crypto.ts";
import { localDate } from "./time.ts";
import { applyCampaignLinks, autoLinkCampaigns, EMAIL_REQUESTS, HAS_LINK } from "./flunter-campaigns.ts";
import { FlunterError, flunterGet, listOf, obj, outcomeGroupKey, outcomeLabels, pagesOf, type Json } from "./flunter.ts";

/** Flunter requests per run (rate limit: 10 in a burst). Each request is one page of up to 1000 calls. */
export const MAX_FLUNTER_REQUESTS = 10;
export const FIRST_SYNC_DAYS = 90;
const CALL_PAGE = 1000;
const TASK_PAGE = 200;
/** Call statuses worth keeping: connected, no answer, busy, completed, failed (not created/ringing/cancelled). */
const KEPT_STATUSES = new Set([3, 4, 5, 7, 8]);

export interface FlunterSyncResult {
  requests: number;
  calls: number;
  callbacks: number;
  attributed: number;
  unattributed: number;
  done: boolean;
  error?: string;
}

const s = (v: unknown, max = 200): string | null => {
  const t = v == null ? "" : String(v).trim();
  return t ? t.slice(0, max) : null;
};
const lowerEmail = (v: unknown) => {
  const e = s(v, 200)?.toLowerCase() ?? null;
  return e && e.includes("@") ? e : null;
};

/** Keeps what reporting and attribution need from a Flunter call. null for calls not worth keeping. */
export function normalizeCall(c: Json, labels: Map<number, string>) {
  const status = Number(c.callStatus);
  const at = new Date(String(c.createdAt ?? ""));
  if (!s(c.uuid) || !KEPT_STATUSES.has(status) || Number.isNaN(at.getTime())) return null;
  const outcomeValue = c.callOutcome == null ? null : Number(c.callOutcome);
  const group = outcomeGroupKey(outcomeValue);
  const contact = obj(c.contact);
  return {
    id: s(c.uuid)!,
    email: lowerEmail(contact.email),
    name: s(contact.name, 120),
    user: s(obj(c.user).uuid, 100),
    campaign: s(obj(c.campaign).name, 120),
    campaignId: s(obj(c.campaign).uuid, 100),
    contactId: s(contact.uuid, 100),
    at: at.toISOString(),
    // Answered: the call connected and the outcome is not "unreachable" (voicemail, no one, ...).
    answered: (status === 3 || status === 7) && group !== "unreachable" ? 1 : 0,
    duration: Math.max(0, Math.round(Number(c.callDuration) || 0)),
    outcome: outcomeValue == null ? null : (labels.get(outcomeValue) ?? null),
    group,
    summary: s(c.transcriptResume, 4000),
    recording: s(c.recordingUrl, 1000),
  };
}

/** A still-open Flunter task -> a callback for "À recontacter". */
export function normalizeTask(t: Json) {
  if (!s(t.uuid) || t.processed === true || Number(t.status) === 3) return null;
  const at = t.scheduledAt ? new Date(String(t.scheduledAt)) : null;
  return {
    id: s(t.uuid)!,
    email: lowerEmail(obj(t.contact).email),
    contactId: s(obj(t.contact).uuid, 100),
    due: at && !Number.isNaN(at.getTime()) ? localDate(at) : null,
    reason: s(t.title, 200) ?? s(t.description, 200),
    // The Flunter user the task is assigned to, for the setter's « Mes rappels ».
    user: s(obj(t.user).uuid, 100),
  };
}

// Prospects of exactly one active client, by lower-case email, for the emails in ?1.
const MATCH = `
m AS (
  SELECT lower(p.email) AS email, max(p.client_id) AS client_id, min(p.id) AS prospect_id
    FROM prospects p JOIN clients c ON c.id = p.client_id AND c.status = 'active'
   WHERE lower(p.email) IN (SELECT json_extract(value, '$.email') FROM json_each(?1))
   GROUP BY lower(p.email)
  HAVING count(DISTINCT p.client_id) = 1
)`;

const UPSERT_CALLS = `
WITH j AS (
  SELECT json_extract(value, '$.id') AS id, json_extract(value, '$.email') AS email, json_extract(value, '$.name') AS name,
         json_extract(value, '$.user') AS user, json_extract(value, '$.campaign') AS campaign, json_extract(value, '$.at') AS at,
         json_extract(value, '$.answered') AS answered, json_extract(value, '$.duration') AS duration,
         json_extract(value, '$.outcome') AS outcome, json_extract(value, '$.group') AS grp,
         json_extract(value, '$.summary') AS summary, json_extract(value, '$.recording') AS recording,
         json_extract(value, '$.campaignId') AS campaign_id, json_extract(value, '$.contactId') AS contact_id
    FROM json_each(?1)
), ${MATCH}
INSERT INTO calls (id, client_id, prospect_id, setter_user_id, source, external_id, campaign_label, contact_label, called_at,
                   answered, duration_s, outcome, contact_email, flunter_user_id, outcome_group, summary, recording_url,
                   flunter_campaign_id, flunter_contact_id, flunter_workspace_id)
SELECT lower(hex(randomblob(16))), m.client_id, m.prospect_id, (SELECT st.user_id FROM setters st WHERE st.flunter_user_id = j.user),
       'flunter', j.id, j.campaign, j.name, j.at, j.answered, j.duration, j.outcome, j.email, j.user, j.grp, j.summary, j.recording,
       j.campaign_id, j.contact_id, ?2
  FROM j LEFT JOIN m ON m.email = j.email
   AND NOT EXISTS (SELECT 1 FROM flunter_campaigns f WHERE f.id = j.campaign_id AND f.client_id IS NOT NULL)
   AND NOT EXISTS (SELECT 1 FROM flunter_workspaces w WHERE w.id = ?2 AND w.client_id IS NOT NULL)
 WHERE true
ON CONFLICT (source, external_id) DO UPDATE SET
  client_id      = coalesce(calls.client_id, excluded.client_id),
  prospect_id    = CASE WHEN calls.client_id IS NULL OR calls.client_id = excluded.client_id
                        THEN coalesce(calls.prospect_id, excluded.prospect_id) ELSE calls.prospect_id END,
  setter_user_id = coalesce(calls.setter_user_id, excluded.setter_user_id),
  campaign_label = excluded.campaign_label,
  contact_label  = excluded.contact_label,
  flunter_campaign_id = coalesce(excluded.flunter_campaign_id, calls.flunter_campaign_id),
  flunter_contact_id  = coalesce(excluded.flunter_contact_id, calls.flunter_contact_id),
  flunter_workspace_id = coalesce(excluded.flunter_workspace_id, calls.flunter_workspace_id),
  contact_email  = excluded.contact_email,
  flunter_user_id = excluded.flunter_user_id,
  answered       = excluded.answered,
  duration_s     = excluded.duration_s,
  outcome        = excluded.outcome,
  outcome_group  = excluded.outcome_group,
  summary        = coalesce(excluded.summary, calls.summary),
  recording_url  = coalesce(excluded.recording_url, calls.recording_url)`;

// Campaigns seen in these calls, for the admin to link. The link itself is never touched here.
const UPSERT_CAMPAIGNS = `
INSERT INTO flunter_campaigns (id, name, updated_at, workspace_id)
SELECT json_extract(value, '$.campaignId'), coalesce(json_extract(value, '$.campaign'), 'Sans nom'), ?2, ?3
  FROM json_each(?1) WHERE json_extract(value, '$.campaignId') IS NOT NULL
ON CONFLICT (id) DO UPDATE SET name = excluded.name, updated_at = excluded.updated_at, workspace_id = coalesce(excluded.workspace_id, workspace_id)
 WHERE name <> excluded.name OR workspace_id IS NOT excluded.workspace_id`;

// Workspaces listed by Flunter. The link and the cursor are never touched here.
const UPSERT_WORKSPACES = `
INSERT INTO flunter_workspaces (id, name, is_default, updated_at)
SELECT json_extract(value, '$.id'), json_extract(value, '$.name'), json_extract(value, '$.isDefault'), ?2 FROM json_each(?1) WHERE true
ON CONFLICT (id) DO UPDATE SET name = excluded.name, is_default = excluded.is_default, updated_at = excluded.updated_at
 WHERE name <> excluded.name OR is_default <> excluded.is_default`;

// Open tasks of one workspace (?2). In a workspace linked to a client: that client, the person found by email among its
// prospects, else the prospect made from the Flunter contact by a linked call. Otherwise: by email, one client only.
// Tasks with no client or no person yet are retried on the next run.
const UPSERT_CALLBACKS = `
WITH j AS (
  SELECT json_extract(value, '$.id') AS id, json_extract(value, '$.email') AS email, json_extract(value, '$.contactId') AS contact_id,
         json_extract(value, '$.due') AS due, json_extract(value, '$.reason') AS reason, json_extract(value, '$.user') AS user
    FROM json_each(?1)
), ${MATCH},
ws AS (SELECT w.client_id FROM flunter_workspaces w WHERE w.id = ?2 AND w.client_id IS NOT NULL),
x AS (
  SELECT j.id, j.due, j.reason, j.user,
         CASE WHEN EXISTS (SELECT 1 FROM ws) THEN (SELECT ws.client_id FROM ws JOIN clients c ON c.id = ws.client_id AND c.status = 'active')
              ELSE m.client_id END AS client_id,
         CASE WHEN EXISTS (SELECT 1 FROM ws) THEN coalesce(
                (SELECT min(p.id) FROM prospects p INDEXED BY prospects_email WHERE p.client_id = (SELECT client_id FROM ws) AND lower(p.email) = +j.email),
                (SELECT p.id FROM prospects p WHERE p.id = 'fl-' || (SELECT client_id FROM ws) || '-' || j.contact_id))
              ELSE m.prospect_id END AS prospect_id,
         CASE WHEN EXISTS (SELECT 1 FROM ws) THEN ?2 END AS workspace_id
    FROM j LEFT JOIN m ON m.email = j.email
)
INSERT INTO follow_ups (id, client_id, prospect_id, kind, source, external_id, due_date, reason, flunter_workspace_id, flunter_user_id)
SELECT lower(hex(randomblob(16))), x.client_id, x.prospect_id, 'callback', 'flunter', x.id, x.due, x.reason, x.workspace_id, x.user
  FROM x
 WHERE x.client_id IS NOT NULL AND x.prospect_id IS NOT NULL
ON CONFLICT (source, external_id) DO UPDATE SET due_date = excluded.due_date, reason = excluded.reason, flunter_user_id = excluded.flunter_user_id`;

// Calls still waiting in "À attribuer" whose email now matches exactly one client (linked workspaces and campaigns decide alone).
// INDEXED BY + CROSS JOIN: look up by email first. Left to itself SQLite reads every prospect of every active client
// for each waiting call, which used up the daily D1 row reads of Workers Free. The "+" is needed too: compared with
// a TEXT column as is, the index on lower(email) is scanned instead of searched.
export const REATTRIBUTE = `
UPDATE calls SET
  client_id   = (SELECT p.client_id FROM prospects p INDEXED BY prospects_email CROSS JOIN clients c ON c.id = p.client_id AND c.status = 'active' WHERE lower(p.email) = +calls.contact_email LIMIT 1),
  prospect_id = (SELECT min(p.id) FROM prospects p INDEXED BY prospects_email CROSS JOIN clients c ON c.id = p.client_id AND c.status = 'active' WHERE lower(p.email) = +calls.contact_email)
 WHERE source = 'flunter' AND client_id IS NULL AND contact_email IS NOT NULL
   AND NOT ${HAS_LINK("calls")}
   AND (SELECT count(DISTINCT p.client_id) FROM prospects p INDEXED BY prospects_email CROSS JOIN clients c ON c.id = p.client_id AND c.status = 'active'
         WHERE lower(p.email) = +calls.contact_email) = 1`;

const REMAP_SETTERS = `
UPDATE calls SET setter_user_id = (SELECT st.user_id FROM setters st WHERE st.flunter_user_id = calls.flunter_user_id)
 WHERE source = 'flunter' AND setter_user_id IS NULL AND flunter_user_id IS NOT NULL`;

/** Links setters to their Flunter user when both use the same email address and neither is linked yet. */
async function linkSettersByEmail(db: Db, key: string, fetchFn: typeof fetch): Promise<void> {
  const { results: unlinked } = await db
    .prepare("SELECT u.id, lower(u.email) AS email FROM users u JOIN setters s ON s.user_id = u.id WHERE s.flunter_user_id IS NULL AND u.active = 1")
    .all<{ id: string; email: string }>();
  if (!unlinked.length) return;
  const users = listOf(await flunterGet<unknown>(key, "/users", fetchFn));
  for (const u of users) {
    const email = lowerEmail(u.email);
    const uuid = s(u.uuid, 100);
    const setter = unlinked.find((x) => x.email === email);
    if (!setter || !uuid) continue;
    await db
      .prepare("UPDATE setters SET flunter_user_id = ?1 WHERE user_id = ?2 AND flunter_user_id IS NULL AND NOT EXISTS (SELECT 1 FROM setters WHERE flunter_user_id = ?1)")
      .bind(uuid, setter.id)
      .run();
  }
}

const isoDay = (d: Date) => d.toISOString().slice(0, 10);
const dayBefore = (day: string) => isoDay(new Date(Date.parse(`${day}T12:00:00Z`) - 86_400_000));

/** One sync run. Never throws for Flunter errors: they are recorded on flunter_account. null when no key. */
export async function syncFlunter(
  db: Db,
  encKey: string,
  opts: { fetchFn?: typeof fetch; maxRequests?: number; now?: Date } = {},
): Promise<FlunterSyncResult | null> {
  const fetchFn = opts.fetchFn ?? fetch;
  const max = Math.max(3, opts.maxRequests ?? MAX_FLUNTER_REQUESTS);
  const now = opts.now ?? new Date();
  const account = await db.prepare("SELECT key_enc FROM flunter_account WHERE id = 1").first<{ key_enc: string }>();
  if (!account) return null;
  const key = await decryptSecret(encKey, account.key_enc);
  const r: FlunterSyncResult = { requests: 0, calls: 0, callbacks: 0, attributed: 0, unattributed: 0, done: false };
  const counted = ((input: string | URL | Request, init?: RequestInit) => {
    r.requests++;
    return fetchFn(input, init);
  }) as typeof fetch;
  const get = (path: string) => flunterGet<unknown>(key, path, counted);

  const today = isoDay(now);
  const firstDay = isoDay(new Date(now.getTime() - FIRST_SYNC_DAYS * 86_400_000));

  try {
    const labels = outcomeLabels(await get("/organization/preferences"));
    await linkSettersByEmail(db, key, counted);

    // 0) The workspaces (one per client).
    const listed = listOf(await get("/workspaces?limit=100"))
      .map((w) => ({ id: s(w.uuid, 100), name: s(w.name, 120) ?? "Sans nom", isDefault: w.isDefault === true ? 1 : 0 }))
      .filter((w) => w.id);
    if (listed.length) await db.prepare(UPSERT_WORKSPACES).bind(JSON.stringify(listed), nowIso()).run();
    // A workspace named after a client is linked before its calls are read, so they never go to anyone else by email.
    await autoLinkCampaigns(db);
    const { results: queue } = await db
      .prepare("SELECT id, cursor FROM flunter_workspaces ORDER BY last_run_at IS NOT NULL, last_run_at")
      .all<{ id: string; cursor: string | null }>();

    for (const ws of queue) {
      // Each workspace needs at least one page of calls and one of tasks.
      if (r.requests > max - 2) break;
      const wq = `workspaceUuid=${encodeURIComponent(ws.id)}`;
      const from = /^\d{4}-\d{2}-\d{2}$/.test(ws.cursor ?? "") ? dayBefore(ws.cursor!) : firstDay;
      let cursor = ws.cursor;
      let finished = false;

      // 1) Calls, oldest first. Keep one request for the callbacks.
      let lastAt: string | null = null;
      for (let page = 1; r.requests < max - 1; page++) {
        const res = await get(
          `/calls?${wq}&limit=${CALL_PAGE}&page=${page}&sort[createdAt]=ASC&search[dateRange][from]=${from}&search[dateRange][to]=${today}`,
        );
        const rows = listOf(res);
        const calls = rows.map((c) => normalizeCall(c, labels)).filter((c) => c !== null);
        if (calls.length) {
          const json = JSON.stringify(calls);
          await db.batch([db.prepare(UPSERT_CAMPAIGNS).bind(json, nowIso(), ws.id), db.prepare(UPSERT_CALLS).bind(json, ws.id), ...applyCampaignLinks(db)]);
        }
        r.calls += calls.length;
        for (const c of rows) {
          const at = s(c.createdAt);
          if (at && (!lastAt || at > lastAt)) lastAt = at;
        }
        const pages = pagesOf(res);
        if (rows.length < CALL_PAGE || (pages !== null && page >= pages)) {
          finished = true;
          break;
        }
      }
      // Finished: next time from today (re-reading yesterday). Not finished: continue from the last day read.
      if (finished) cursor = today;
      else if (lastAt) {
        const lastDay = isoDay(new Date(lastAt));
        if (!cursor || lastDay > cursor) cursor = lastDay;
      }

      // 2) Open callbacks (to do, overdue). Unmatched ones are retried on the next run.
      for (let page = 1; r.requests < max; page++) {
        const res = await get(`/tasks?${wq}&limit=${TASK_PAGE}&page=${page}&search[status][]=1&search[status][]=2`);
        const rows = listOf(res);
        const tasks = rows.map(normalizeTask).filter((t) => t !== null);
        if (tasks.length) r.callbacks += (await db.prepare(UPSERT_CALLBACKS).bind(JSON.stringify(tasks), ws.id).run()).meta.changes ?? 0;
        const pages = pagesOf(res);
        if (rows.length < TASK_PAGE || (pages !== null && page >= pages)) break;
      }

      await db
        .prepare("UPDATE flunter_workspaces SET cursor = ?2, last_run_at = CASE WHEN ?3 THEN ?4 ELSE last_run_at END WHERE id = ?1")
        .bind(ws.id, cursor, finished ? 1 : 0, nowIso())
        .run();
      if (!finished) break;
    }
    // Done when every workspace is read up to today (the others continue at the next runs).
    r.done = !(await db.prepare("SELECT 1 FROM flunter_workspaces WHERE cursor IS NULL OR cursor < ? LIMIT 1").bind(today).first());
  } catch (e) {
    if (!(e instanceof FlunterError)) throw e;
    r.error = e.message;
  }

  // 3) Link new workspaces and campaigns named after a client, before any call is attributed below.
  await autoLinkCampaigns(db);

  // 4) Finish links made possible since (new Lemlist prospects, new setter links), then email requests.
  await db.batch([...applyCampaignLinks(db), db.prepare(REATTRIBUTE), db.prepare(REMAP_SETTERS), db.prepare(EMAIL_REQUESTS)]);
  const counts = await db
    .prepare("SELECT count(client_id) AS attributed, count(*) - count(client_id) AS unattributed FROM calls WHERE source = 'flunter'")
    .first<{ attributed: number; unattributed: number }>();
  r.attributed = counts?.attributed ?? 0;
  r.unattributed = counts?.unattributed ?? 0;

  const at = nowIso();
  await db
    .prepare("UPDATE flunter_account SET last_run_at = ?1, last_ok_at = coalesce(?2, last_ok_at), last_error = ?3 WHERE id = 1")
    .bind(at, r.error ? null : at, r.error ?? null)
    .run();
  return r;
}
