// Numbers for dashboards: email (Lemlist) and phone (Flunter) totals, month by month, per day.
// Every function takes the client id explicitly. Client pages must reach them through
// clientScope() (which passes the session's client), never directly.

import type { Db } from "./db.ts";
import { localDate, monthRange, type Range } from "./time.ts";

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
export async function meetingVerdicts(db: Db, clientId: string, range: Range, now: Date = new Date()): Promise<MeetingVerdicts> {
  const to = range.to < now.toISOString() ? range.to : now.toISOString();
  const r = await db
    .prepare(
      `SELECT count(*) AS held,
              count(CASE WHEN qualification = 'qualified' THEN 1 END) AS qualified,
              count(CASE WHEN qualification = 'not_qualified' THEN 1 END) AS notQualified,
              count(CASE WHEN attendance = 'attended' THEN 1 END) AS attended,
              count(CASE WHEN attendance = 'no_show' THEN 1 END) AS noShow,
              count(CASE WHEN qualification IS NULL OR attendance IS NULL THEN 1 END) AS awaiting
         FROM meetings WHERE client_id = ?1 AND status <> 'cancelled' AND meeting_at >= ?2 AND meeting_at < ?3`,
    )
    .bind(clientId, range.from, to)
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
export async function phoneTotals(db: Db, clientId: string, range: Range): Promise<PhoneTotals> {
  const [calls, meetings, requests] = await Promise.all([
    db
      .prepare("SELECT count(*) AS calls, coalesce(sum(answered), 0) AS answered FROM calls WHERE client_id = ?1 AND called_at >= ?2 AND called_at < ?3")
      .bind(clientId, range.from, range.to)
      .first<{ calls: number; answered: number }>(),
    db
      .prepare(
        "SELECT count(*) AS n FROM meetings WHERE client_id = ?1 AND status <> 'cancelled' AND coalesce(call_at, created_at) >= ?2 AND coalesce(call_at, created_at) < ?3",
      )
      .bind(clientId, range.from, range.to)
      .first<{ n: number }>(),
    db
      .prepare("SELECT count(*) AS n FROM follow_ups WHERE client_id = ?1 AND kind = 'email_request' AND created_at >= ?2 AND created_at < ?3")
      .bind(clientId, range.from, range.to)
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
      .prepare(`SELECT ${calls.sql} AS month, count(*) AS calls, coalesce(sum(answered), 0) AS answered FROM calls WHERE client_id = ? GROUP BY month`)
      .bind(...calls.params, clientId)
      .all<{ month: string | null; calls: number; answered: number }>(),
    db
      .prepare(`SELECT ${meetings.sql} AS month, count(*) AS meetings FROM meetings WHERE client_id = ? AND status <> 'cancelled' GROUP BY month`)
      .bind(...meetings.params, clientId)
      .all<{ month: string | null; meetings: number }>(),
    db
      .prepare(`SELECT ${requests.sql} AS month, count(*) AS emailRequests FROM follow_ups WHERE client_id = ? AND kind = 'email_request' GROUP BY month`)
      .bind(...requests.params, clientId)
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
export async function callsPerDay(db: Db, clientId: string, range: Range): Promise<{ date: string; calls: number; answered: number }[]> {
  const { results } = await db
    .prepare("SELECT called_at, answered FROM calls WHERE client_id = ?1 AND called_at >= ?2 AND called_at < ?3")
    .bind(clientId, range.from, range.to)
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

export const pct = (part: number, total: number) => (total ? `${Math.round((part / total) * 100)} %` : "—");
