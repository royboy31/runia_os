// Numbers for dashboards: email (Lemlist) and phone (Flunter) totals, month by month, per day.
// Every function takes the client id explicitly. Client pages must reach them through
// clientScope() (which passes the session's client), never directly.

import type { Db } from "./db.ts";
import { localDate, monthRange, type Range } from "./time.ts";

// Calls, meetings and email requests follow the prospect: they count for a Lemlist campaign when the prospect has
// email activity in it (same rule as campaignTargets). Parameters: campaign or null, client, campaign.
const IN_CAMPAIGN = "(? IS NULL OR prospect_id IN (SELECT prospect_id FROM email_events WHERE client_id = ? AND campaign_id = ?))";
const inCampaign = (clientId: string, campaignId?: string) => [campaignId || null, clientId, campaignId || null];

export interface EmailTotals {
  sent: number;
  opened: number;
  replied: number;
  interested: number;
}

export interface PhoneTotals {
  calls: number;
  answered: number;
  meetings: number;
  emailRequests: number;
}

export interface MeetingVerdicts {
  held: number; // meetings that took place in the period (not cancelled)
  qualified: number;
  notQualified: number;
  attended: number;
  noShow: number;
  awaiting: number; // held, but qualification or attendance not given yet
}

/**
 * The client's own verdicts on the meetings held in a period (by meeting date, cancelled ones left out).
 * Unknown attendance is counted as "awaiting", never as a no-show.
 */
export async function meetingVerdicts(db: Db, clientId: string, range: Range, campaignId?: string, now: Date = new Date()): Promise<MeetingVerdicts> {
  const to = range.to < now.toISOString() ? range.to : now.toISOString();
  const r = await db
    .prepare(
      `SELECT count(*) AS held,
              count(CASE WHEN qualification = 'qualified' THEN 1 END) AS qualified,
              count(CASE WHEN qualification = 'not_qualified' THEN 1 END) AS notQualified,
              count(CASE WHEN attendance = 'attended' THEN 1 END) AS attended,
              count(CASE WHEN attendance = 'no_show' THEN 1 END) AS noShow,
              count(CASE WHEN qualification IS NULL OR attendance IS NULL THEN 1 END) AS awaiting
         FROM meetings WHERE client_id = ? AND status <> 'cancelled' AND meeting_at >= ? AND meeting_at < ? AND ${IN_CAMPAIGN}`,
    )
    .bind(clientId, range.from, to, ...inCampaign(clientId, campaignId))
    .first<MeetingVerdicts>();
  return { held: r?.held ?? 0, qualified: r?.qualified ?? 0, notQualified: r?.notQualified ?? 0, attended: r?.attended ?? 0, noShow: r?.noShow ?? 0, awaiting: r?.awaiting ?? 0 };
}

/** sent = emails sent; opened/replied/interested = distinct prospects (one person opening 5 times counts once). */
export async function emailTotals(db: Db, clientId: string, range: Range, campaignId?: string): Promise<EmailTotals> {
  const row = await db
    .prepare(
      `SELECT count(CASE WHEN type = 'sent' THEN 1 END) AS sent,
              count(DISTINCT CASE WHEN type = 'opened' THEN prospect_id END) AS opened,
              count(DISTINCT CASE WHEN type = 'replied' THEN prospect_id END) AS replied,
              count(DISTINCT CASE WHEN type = 'interested' THEN prospect_id END) AS interested
         FROM email_events
        WHERE client_id = ?1 AND occurred_at >= ?2 AND occurred_at < ?3 AND (?4 IS NULL OR campaign_id = ?4)`,
    )
    .bind(clientId, range.from, range.to, campaignId || null)
    .first<EmailTotals>();
  return row ?? { sent: 0, opened: 0, replied: 0, interested: 0 };
}

/** "RDV pris" counts meetings by the date of the call that booked them; cancelled ones are left out. */
export async function phoneTotals(db: Db, clientId: string, range: Range, campaignId?: string): Promise<PhoneTotals> {
  const params = [clientId, range.from, range.to, ...inCampaign(clientId, campaignId)];
  const [calls, meetings, requests] = await Promise.all([
    db
      .prepare(`SELECT count(*) AS calls, coalesce(sum(answered), 0) AS answered FROM calls WHERE client_id = ? AND called_at >= ? AND called_at < ? AND ${IN_CAMPAIGN}`)
      .bind(...params)
      .first<{ calls: number; answered: number }>(),
    db
      .prepare(
        `SELECT count(*) AS n FROM meetings WHERE client_id = ? AND status <> 'cancelled' AND coalesce(call_at, created_at) >= ? AND coalesce(call_at, created_at) < ? AND ${IN_CAMPAIGN}`,
      )
      .bind(...params)
      .first<{ n: number }>(),
    db
      .prepare(`SELECT count(*) AS n FROM follow_ups WHERE client_id = ? AND kind = 'email_request' AND created_at >= ? AND created_at < ? AND ${IN_CAMPAIGN}`)
      .bind(...params)
      .first<{ n: number }>(),
  ]);
  return { calls: calls?.calls ?? 0, answered: calls?.answered ?? 0, meetings: meetings?.n ?? 0, emailRequests: requests?.n ?? 0 };
}

/** SQL "CASE WHEN col in month 1 THEN '2026-12' WHEN ... END" using Brussels month boundaries. */
function monthCase(column: string, months: string[]) {
  const params: string[] = [];
  const whens = months.map((ym) => {
    const r = monthRange(ym);
    params.push(r.from, r.to, ym);
    return `WHEN ${column} >= ? AND ${column} < ? THEN ?`;
  });
  return { sql: `CASE ${whens.join(" ")} END`, params };
}

export interface MonthRow extends EmailTotals, PhoneTotals {
  month: string;
}

/** One row per month (months given newest first), for the "mois par mois" table. */
export async function monthlyTotals(db: Db, clientId: string, months: string[], campaignId?: string): Promise<MonthRow[]> {
  const emails = monthCase("occurred_at", months);
  const calls = monthCase("called_at", months);
  const meetings = monthCase("coalesce(call_at, created_at)", months);
  const requests = monthCase("created_at", months);
  const [e, c, m, r] = await Promise.all([
    db
      .prepare(
        `SELECT ${emails.sql} AS month,
                count(CASE WHEN type = 'sent' THEN 1 END) AS sent,
                count(DISTINCT CASE WHEN type = 'opened' THEN prospect_id END) AS opened,
                count(DISTINCT CASE WHEN type = 'replied' THEN prospect_id END) AS replied,
                count(DISTINCT CASE WHEN type = 'interested' THEN prospect_id END) AS interested
           FROM email_events WHERE client_id = ? AND (? IS NULL OR campaign_id = ?) GROUP BY month`,
      )
      .bind(...emails.params, clientId, campaignId || null, campaignId || null)
      .all<{ month: string | null } & EmailTotals>(),
    db
      .prepare(`SELECT ${calls.sql} AS month, count(*) AS calls, coalesce(sum(answered), 0) AS answered FROM calls WHERE client_id = ? AND ${IN_CAMPAIGN} GROUP BY month`)
      .bind(...calls.params, clientId, ...inCampaign(clientId, campaignId))
      .all<{ month: string | null; calls: number; answered: number }>(),
    db
      .prepare(`SELECT ${meetings.sql} AS month, count(*) AS meetings FROM meetings WHERE client_id = ? AND status <> 'cancelled' AND ${IN_CAMPAIGN} GROUP BY month`)
      .bind(...meetings.params, clientId, ...inCampaign(clientId, campaignId))
      .all<{ month: string | null; meetings: number }>(),
    db
      .prepare(`SELECT ${requests.sql} AS month, count(*) AS emailRequests FROM follow_ups WHERE client_id = ? AND kind = 'email_request' AND ${IN_CAMPAIGN} GROUP BY month`)
      .bind(...requests.params, clientId, ...inCampaign(clientId, campaignId))
      .all<{ month: string | null; emailRequests: number }>(),
  ]);
  const find = <T extends { month: string | null }>(rows: T[], ym: string) => rows.find((x) => x.month === ym);
  return months.map((ym) => ({
    month: ym,
    sent: find(e.results, ym)?.sent ?? 0,
    opened: find(e.results, ym)?.opened ?? 0,
    replied: find(e.results, ym)?.replied ?? 0,
    interested: find(e.results, ym)?.interested ?? 0,
    calls: find(c.results, ym)?.calls ?? 0,
    answered: find(c.results, ym)?.answered ?? 0,
    meetings: find(m.results, ym)?.meetings ?? 0,
    emailRequests: find(r.results, ym)?.emailRequests ?? 0,
  }));
}

/** Calls per local day in a range: [{ date: "2026-12-01", calls, answered }], every day included. */
export async function callsPerDay(db: Db, clientId: string, range: Range, campaignId?: string): Promise<{ date: string; calls: number; answered: number }[]> {
  const { results } = await db
    .prepare(`SELECT called_at, answered FROM calls WHERE client_id = ? AND called_at >= ? AND called_at < ? AND ${IN_CAMPAIGN}`)
    .bind(clientId, range.from, range.to, ...inCampaign(clientId, campaignId))
    .all<{ called_at: string; answered: number }>();
  const days = new Map<string, { calls: number; answered: number }>();
  for (let t = new Date(range.from).getTime() + 3_600_000 * 3; t < new Date(range.to).getTime(); t += 86_400_000) {
    days.set(localDate(new Date(t)), { calls: 0, answered: 0 });
  }
  for (const r of results) {
    const d = days.get(localDate(r.called_at));
    if (d) {
      d.calls++;
      d.answered += r.answered ? 1 : 0;
    }
  }
  return [...days.entries()].map(([date, v]) => ({ date, ...v }));
}

export async function lemlistCampaigns(db: Db, clientId: string) {
  const { results } = await db
    .prepare("SELECT id, name, status FROM lemlist_campaigns WHERE client_id = ? ORDER BY name COLLATE NOCASE")
    .bind(clientId)
    .all<{ id: string; name: string; status: string | null }>();
  return results;
}

export interface CampaignTarget {
  id: string;
  name: string;
  status: string | null;
  /** true = Lemlist's own numbers (its "Performance" page); false = counted from the synced activity until then. */
  fromLemlist: boolean;
  leads: number; // leads in the campaign, contacted or not
  contacted: number; // leads reached at least once
  sent: number; // emails sent
  // leads (one person opening 5 times counts once)
  opened: number;
  interacted: number; // clicked or replied
  replied: number;
  interested: number;
  notInterested: number;
  unsubscribed: number;
  bounced: number; // emails
}

const CAMPAIGN_ORDER: Record<string, number> = { running: 0, paused: 1, errors: 2, ended: 3, draft: 4, archived: 5 };

/**
 * The client's "cibles": every Lemlist campaign (running, paused, ended, draft...), since its start.
 * Figures are Lemlist's own once its stats were read (lemlist-sync step 3), so they match what Lemlist shows,
 * leads not contacted yet included. Lemlist books no meetings: meetings come from Flunter calls only.
 */
export async function campaignTargets(db: Db, clientId: string): Promise<CampaignTarget[]> {
  const { results } = await db
    .prepare(
      `WITH ev AS (
         SELECT campaign_id,
                count(DISTINCT prospect_id) AS people,
                count(CASE WHEN type = 'sent' THEN 1 END) AS sent,
                count(DISTINCT CASE WHEN type = 'sent' THEN prospect_id END) AS contacted,
                count(DISTINCT CASE WHEN type = 'opened' THEN prospect_id END) AS opened,
                count(DISTINCT CASE WHEN type IN ('clicked', 'replied') THEN prospect_id END) AS interacted,
                count(DISTINCT CASE WHEN type = 'replied' THEN prospect_id END) AS replied,
                count(DISTINCT CASE WHEN type = 'interested' THEN prospect_id END) AS interested,
                count(DISTINCT CASE WHEN type = 'not_interested' THEN prospect_id END) AS not_interested,
                count(DISTINCT CASE WHEN type = 'unsubscribed' THEN prospect_id END) AS unsubscribed,
                count(CASE WHEN type = 'bounced' THEN 1 END) AS bounced
           FROM email_events
          WHERE client_id = ?1 AND campaign_id IS NOT NULL
          GROUP BY campaign_id
       )
       SELECT k.id, k.name, k.status, k.leads_total IS NOT NULL AS fromLemlist,
              coalesce(k.leads_total, e.people, 0) AS leads,
              coalesce(k.leads_reached, e.contacted, 0) AS contacted,
              coalesce(k.messages_sent, e.sent, 0) AS sent,
              coalesce(k.leads_opened, e.opened, 0) AS opened,
              coalesce(k.leads_interacted, e.interacted, 0) AS interacted,
              coalesce(k.leads_answered, e.replied, 0) AS replied,
              coalesce(k.leads_interested, e.interested, 0) AS interested,
              coalesce(k.leads_not_interested, e.not_interested, 0) AS notInterested,
              coalesce(k.leads_unsubscribed, e.unsubscribed, 0) AS unsubscribed,
              coalesce(k.messages_bounced, e.bounced, 0) AS bounced
         FROM lemlist_campaigns k LEFT JOIN ev e ON e.campaign_id = k.id
        WHERE k.client_id = ?1`,
    )
    .bind(clientId)
    .all<CampaignTarget & { fromLemlist: number | boolean }>();
  for (const r of results) r.fromLemlist = Boolean(r.fromLemlist);
  return results.sort(
    (a, b) => (CAMPAIGN_ORDER[a.status ?? ""] ?? 6) - (CAMPAIGN_ORDER[b.status ?? ""] ?? 6) || a.name.localeCompare(b.name, "fr"),
  );
}

export const CAMPAIGN_STATUS: Record<string, { text: string; badge: string }> = {
  running: { text: "En cours", badge: "ok" },
  paused: { text: "En pause", badge: "warn" },
  ended: { text: "Terminée", badge: "" },
  draft: { text: "En préparation", badge: "" },
  errors: { text: "En erreur", badge: "danger" },
  archived: { text: "Archivée", badge: "" },
};

export const pct =(part: number, total: number) => (total ? `${Math.round((part / total) * 100)} %` : "—");

/** One decimal, French style, like Lemlist's own rates: 79 / 176 -> "44,9 %". */
export const pct1 = (part: number, total: number) =>
  total ? `${(Math.round((part / total) * 1000) / 10).toLocaleString("fr-BE", { minimumFractionDigits: 1, maximumFractionDigits: 1 })} %` : "—";
