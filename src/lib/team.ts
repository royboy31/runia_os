// Setter numbers, the leaderboard and the billable count (admin and setter pages only).

import type { Db } from "./db.ts";
import { nowIso } from "./db.ts";
import type { Range } from "./time.ts";

/**
 * Leaderboard points, set by an admin on the Classement page (`settings` table): points for each meeting
 * booked (not cancelled), plus a bonus for each meeting the client marked qualified and attended.
 */
export interface PointsRule {
  perMeeting: number;
  perBillable: number;
}
export const DEFAULT_POINTS: PointsRule = { perMeeting: 10, perBillable: 0 };
/** Kept for older callers: the default points per meeting. */
export const POINTS_PER_MEETING = DEFAULT_POINTS.perMeeting;

const clampPoints = (n: number) => (Number.isFinite(n) ? Math.max(0, Math.min(1000, Math.round(n))) : 0);

export async function getPointsRule(db: Db): Promise<PointsRule> {
  const row = await db.prepare("SELECT value FROM settings WHERE key = 'points_rule'").first<{ value: string }>();
  if (!row) return { ...DEFAULT_POINTS };
  try {
    const v = JSON.parse(row.value) as Partial<PointsRule>;
    return { perMeeting: clampPoints(Number(v.perMeeting ?? DEFAULT_POINTS.perMeeting)), perBillable: clampPoints(Number(v.perBillable ?? 0)) };
  } catch {
    return { ...DEFAULT_POINTS };
  }
}

export async function setPointsRule(db: Db, rule: PointsRule): Promise<PointsRule> {
  const r = { perMeeting: clampPoints(rule.perMeeting), perBillable: clampPoints(rule.perBillable) };
  await db
    .prepare("INSERT INTO settings (key, value, updated_at) VALUES ('points_rule', ?1, ?2) ON CONFLICT (key) DO UPDATE SET value = ?1, updated_at = ?2")
    .bind(JSON.stringify(r), nowIso())
    .run();
  return r;
}

export const pointsFor = (r: { meetings: number; qualified_attended: number }, rule: PointsRule) =>
  r.meetings * rule.perMeeting + r.qualified_attended * rule.perBillable;

export interface SetterStats {
  user_id: string;
  name: string;
  calls: number;
  answered: number;
  talk_s: number;
  meetings: number;
  qualified_attended: number;
  no_shows: number;
  monthly_goal: number | null;
  points: number;
}

/** Numbers for every active setter over a period. Meetings count by the date of the booking call. */
export async function setterStats(db: Db, range: Range, rule?: PointsRule): Promise<SetterStats[]> {
  const points = rule ?? (await getPointsRule(db));
  const { results } = await db
    .prepare(
      `SELECT u.id AS user_id, u.name, s.monthly_goal,
              (SELECT count(*) FROM calls k WHERE k.setter_user_id = u.id AND k.called_at >= ?1 AND k.called_at < ?2) AS calls,
              (SELECT coalesce(sum(k.answered), 0) FROM calls k WHERE k.setter_user_id = u.id AND k.called_at >= ?1 AND k.called_at < ?2) AS answered,
              (SELECT coalesce(sum(k.duration_s), 0) FROM calls k WHERE k.setter_user_id = u.id AND k.called_at >= ?1 AND k.called_at < ?2) AS talk_s,
              (SELECT count(*) FROM meetings m WHERE m.setter_user_id = u.id AND m.status <> 'cancelled'
                  AND coalesce(m.call_at, m.created_at) >= ?1 AND coalesce(m.call_at, m.created_at) < ?2) AS meetings,
              (SELECT count(*) FROM meetings m WHERE m.setter_user_id = u.id AND m.status <> 'cancelled'
                  AND m.qualification = 'qualified' AND m.attendance = 'attended'
                  AND coalesce(m.call_at, m.created_at) >= ?1 AND coalesce(m.call_at, m.created_at) < ?2) AS qualified_attended,
              (SELECT count(*) FROM meetings m WHERE m.setter_user_id = u.id AND m.status <> 'cancelled' AND m.attendance = 'no_show'
                  AND coalesce(m.call_at, m.created_at) >= ?1 AND coalesce(m.call_at, m.created_at) < ?2) AS no_shows
         FROM users u LEFT JOIN setters s ON s.user_id = u.id
        WHERE u.role = 'setter' AND u.active = 1`,
    )
    .bind(range.from, range.to)
    .all<Omit<SetterStats, "points">>();
  return results
    .map((r) => ({ ...r, points: pointsFor(r, points) }))
    .sort((a, b) => b.points - a.points || b.qualified_attended - a.qualified_attended || b.calls - a.calls || a.name.localeCompare(b.name));
}

export async function setSetterGoal(db: Db, userId: string, goal: number | null): Promise<void> {
  const g = goal === null || Number.isNaN(goal) ? null : Math.max(0, Math.min(1000, Math.round(goal)));
  await db.prepare("INSERT INTO setters (user_id, monthly_goal) VALUES (?1, ?2) ON CONFLICT (user_id) DO UPDATE SET monthly_goal = ?2").bind(userId, g).run();
}

export interface ClientOverview {
  id: string;
  name: string;
  status: string;
  meetings: number;
  billable: number;
  no_shows: number;
  to_qualify: number;
  lemlist_key_last4: string | null;
  last_ok_at: string | null;
  last_error: string | null;
}

/**
 * Per client for a month: meetings held that month (by meeting date), billable = qualified AND
 * attended, no-shows, and past meetings still waiting for the client's verdict.
 */
export async function clientsOverview(db: Db, range: Range, now: string): Promise<ClientOverview[]> {
  const { results } = await db
    .prepare(
      `SELECT c.id, c.name, c.status, c.lemlist_key_last4, s.last_ok_at, s.last_error,
              count(m.id) AS meetings,
              count(CASE WHEN m.qualification = 'qualified' AND m.attendance = 'attended' THEN 1 END) AS billable,
              count(CASE WHEN m.attendance = 'no_show' THEN 1 END) AS no_shows,
              count(CASE WHEN m.meeting_at < ?3 AND (m.qualification IS NULL OR m.attendance IS NULL) THEN 1 END) AS to_qualify
         FROM clients c
         LEFT JOIN lemlist_sync s ON s.client_id = c.id
         LEFT JOIN meetings m ON m.client_id = c.id AND m.status <> 'cancelled' AND m.meeting_at >= ?1 AND m.meeting_at < ?2
        GROUP BY c.id
        ORDER BY c.status, c.name COLLATE NOCASE`,
    )
    .bind(range.from, range.to, now)
    .all<ClientOverview>();
  return results;
}
