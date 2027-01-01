// Meetings, prospect history, follow-up lists and the setters' "À traiter" queue.
// Functions that read one client's data take the client id explicitly: client pages call them
// only through clientScope() (session client), admin and setter pages call them directly.

import type { Db } from "./db.ts";
import { nowIso } from "./db.ts";
import { foldText } from "./prospects.ts";
import { customRange, isValidTimezone, localDate, TZ, zonedToUtc, type Range } from "./time.ts";

export class MeetingError extends Error {}

export type Qualification = "qualified" | "not_qualified";
export type Attendance = "attended" | "no_show";

export interface MeetingRow {
  id: string;
  client_id: string;
  client_name: string;
  prospect_id: string;
  first_name: string | null;
  last_name: string | null;
  company: string | null;
  email: string | null;
  phone: string | null;
  job_title: string | null;
  setter_name: string | null;
  setter_user_id: string | null;
  source: string;
  call_at: string | null;
  /** When the meeting was booked: the booking call, else when it was recorded (as the "Rendez-vous pris" tile counts it). */
  booked_at: string;
  meeting_at: string;
  timezone: string;
  status: "active" | "moved" | "cancelled";
  qualification: Qualification | null;
  qualification_reason: string | null;
  attendance: Attendance | null;
  client_note: string | null;
  call_summary: string | null;
  recording_url: string | null;
  /** Name of the admin who added it by hand, else null. */
  added_by_name: string | null;
  /** Short note typed by the setter when confirming the meeting; the client reads it. */
  setter_note: string | null;
  /** Result of the confirmation call made the day before (setters and admins only). */
  confirmation: Confirmation | null;
  confirmation_at: string | null;
}

export type Confirmation = "confirmed" | "unreachable" | "to_move";
export const CONFIRMATIONS: Record<Confirmation, { text: string; badge: string }> = {
  confirmed: { text: "Confirmé", badge: "ok" },
  unreachable: { text: "Pas joint", badge: "warn" },
  to_move: { text: "À déplacer", badge: "danger" },
};

const MEETING_SELECT = `
SELECT m.id, m.client_id, c.name AS client_name, m.prospect_id, p.first_name, p.last_name, p.company, p.email, p.phone, p.job_title,
       u.name AS setter_name, m.setter_user_id, m.source, m.call_at, coalesce(m.call_at, m.created_at) AS booked_at, m.meeting_at, m.timezone, m.status, m.qualification,
       m.qualification_reason, m.attendance, m.client_note, m.call_summary, m.recording_url, ab.name AS added_by_name,
       m.setter_note, m.confirmation, m.confirmation_at
  FROM meetings m
  JOIN prospects p ON p.id = m.prospect_id
  JOIN clients c ON c.id = m.client_id
  LEFT JOIN users u ON u.id = m.setter_user_id
  LEFT JOIN users ab ON ab.id = m.added_by`;

export const prospectName = (p: { first_name: string | null; last_name: string | null; email?: string | null }) =>
  [p.first_name, p.last_name].filter(Boolean).join(" ") || p.email || "Contact sans nom";

export const isBillable = (m: Pick<MeetingRow, "status" | "qualification" | "attendance">) =>
  m.status !== "cancelled" && m.qualification === "qualified" && m.attendance === "attended";

/**
 * Where a meeting stands, one stage each (for the setter's status summary). Order matters: a cancelled
 * meeting is only "cancelled", a future one only "upcoming"; a no-show is a no-show whatever its
 * qualification; then not qualified; then billable (qualified and attended); anything else past is
 * still waiting for the client's verdict.
 */
export type MeetingStage = "upcoming" | "awaiting" | "billable" | "not_qualified" | "no_show" | "cancelled";
/**
 * Detail behind a client dashboard tile (clickable stats). Each filter matches how the tile counts:
 * cancelled meetings never count; verdict filters on the meeting date, "pris" on the booking date.
 */
export const MEETING_FILTERS = {
  qualifies: "Qualifiés",
  "pas-qualifies": "Pas qualifiés",
  honores: "Honorés",
  "no-show": "No-show",
  "sans-avis": "Sans avis",
  tenus: "Hors annulés",
} as const;
export type MeetingFilter = keyof typeof MEETING_FILTERS;
export const isMeetingFilter = (s: string): s is MeetingFilter => s in MEETING_FILTERS;

export function filterMeetings<M extends Pick<MeetingRow, "status" | "meeting_at" | "booked_at" | "qualification" | "attendance">>(
  rows: M[],
  f: { filter?: MeetingFilter | ""; meetingRange?: Range; bookedRange?: Range },
): M[] {
  // A tile filter or a booking month never shows a cancelled meeting (the tiles do not count them). A meeting month
  // alone is the list's own month filter: it keeps them, so « décembre » + « Annulés » finds the cancelled ones.
  const test: Record<MeetingFilter, (m: M) => boolean> = {
    qualifies: (m) => m.qualification === "qualified",
    "pas-qualifies": (m) => m.qualification === "not_qualified",
    honores: (m) => m.attendance === "attended",
    "no-show": (m) => m.attendance === "no_show",
    "sans-avis": (m) => !m.qualification || !m.attendance,
    tenus: () => true,
  };
  const keepCancelled = !f.filter && !f.bookedRange;
  if (!f.filter && !f.meetingRange && !f.bookedRange) return rows;
  return rows.filter(
    (m) =>
      (keepCancelled || m.status !== "cancelled") &&
      (!f.filter || test[f.filter](m)) &&
      (!f.meetingRange || (m.meeting_at >= f.meetingRange.from && m.meeting_at < f.meetingRange.to)) &&
      (!f.bookedRange || (m.booked_at >= f.bookedRange.from && m.booked_at < f.bookedRange.to)),
  );
}

export const MEETING_STAGES: MeetingStage[] = ["upcoming", "awaiting", "billable", "not_qualified", "no_show", "cancelled"];
export function meetingStage(m: Pick<MeetingRow, "status" | "meeting_at" | "qualification" | "attendance">, now: string): MeetingStage {
  if (m.status === "cancelled") return "cancelled";
  if (m.meeting_at > now) return "upcoming";
  if (m.attendance === "no_show") return "no_show";
  if (m.qualification === "not_qualified") return "not_qualified";
  if (isBillable(m)) return "billable";
  return "awaiting";
}

/** What listMeetings filters on (named apart from MeetingFilter, the tile filter above). */
export interface MeetingQuery {
  clientId?: string;
  setterUserId?: string;
  prospectId?: string;
  when?: "upcoming" | "past" | "all";
  range?: Range; // on meeting_at
  limit?: number;
}

export async function listMeetings(db: Db, f: MeetingQuery = {}): Promise<MeetingRow[]> {
  const where: string[] = [];
  const params: unknown[] = [];
  if (f.clientId) {
    where.push("m.client_id = ?");
    params.push(f.clientId);
  }
  if (f.setterUserId) {
    where.push("m.setter_user_id = ?");
    params.push(f.setterUserId);
  }
  if (f.prospectId) {
    where.push("m.prospect_id = ?");
    params.push(f.prospectId);
  }
  if (f.range) {
    where.push("m.meeting_at >= ? AND m.meeting_at < ?");
    params.push(f.range.from, f.range.to);
  }
  const now = nowIso();
  if (f.when === "upcoming") {
    where.push("m.meeting_at >= ? AND m.status <> 'cancelled'");
    params.push(now);
  } else if (f.when === "past") {
    where.push("m.meeting_at < ?");
    params.push(now);
  }
  const order = f.when === "upcoming" ? "m.meeting_at ASC" : "m.meeting_at DESC";
  params.push(Math.min(Math.max(f.limit ?? 300, 1), 1000));
  const { results } = await db
    .prepare(`${MEETING_SELECT} ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY ${order} LIMIT ?`)
    .bind(...params)
    .all<MeetingRow>();
  return results;
}

export async function getMeeting(db: Db, clientId: string, meetingId: string): Promise<MeetingRow | null> {
  return db.prepare(`${MEETING_SELECT} WHERE m.id = ? AND m.client_id = ?`).bind(meetingId, clientId).first<MeetingRow>();
}

/** Past meetings of a client still waiting for its verdict (qualification or attendance missing). */
export async function countAwaitingFeedback(db: Db, clientId: string): Promise<number> {
  const r = await db
    .prepare("SELECT count(*) AS n FROM meetings WHERE client_id = ? AND status <> 'cancelled' AND meeting_at < ? AND (qualification IS NULL OR attendance IS NULL)")
    .bind(clientId, nowIso())
    .first<{ n: number }>();
  return r?.n ?? 0;
}

/** The client's verdict on a meeting. "Pas qualifié" needs a reason; attendance can stay unknown. */
export async function setMeetingFeedback(
  db: Db,
  clientId: string,
  meetingId: string,
  input: { qualification: string; reason: string; attendance: string; note: string },
): Promise<void> {
  const q = input.qualification === "qualified" || input.qualification === "not_qualified" ? input.qualification : null;
  const a = input.attendance === "attended" || input.attendance === "no_show" ? input.attendance : null;
  const reason = input.reason.trim().slice(0, 500) || null;
  const note = input.note.trim().slice(0, 2000) || null;
  if (q === "not_qualified" && !reason) throw new MeetingError("Indique pourquoi le rendez-vous n'est pas qualifié.");
  const m = await getMeeting(db, clientId, meetingId);
  if (!m) throw new MeetingError("Rendez-vous introuvable.");
  if (a && m.meeting_at > nowIso()) throw new MeetingError("La présence s'indique une fois le rendez-vous passé.");
  await db
    .prepare(
      "UPDATE meetings SET qualification = ?, qualification_reason = ?, attendance = ?, client_note = ?, updated_at = ? WHERE id = ? AND client_id = ?",
    )
    .bind(q, q === "not_qualified" ? reason : null, a, note, nowIso(), meetingId, clientId)
    .run();
}

export interface HistoryItem {
  at: string;
  kind: "email" | "call" | "meeting" | "follow_up";
  label: string;
  detail: string | null;
}

const EMAIL_LABELS: Record<string, string> = {
  sent: "E-mail envoyé",
  opened: "E-mail ouvert",
  clicked: "Lien cliqué",
  replied: "A répondu à l'e-mail",
  bounced: "E-mail non distribué",
  interested: "Marqué intéressé",
  not_interested: "Marqué pas intéressé",
  unsubscribed: "Désinscrit",
};

/** Everything that happened with one prospect of one client, newest first. */
export async function prospectHistory(db: Db, clientId: string, prospectId: string): Promise<HistoryItem[]> {
  const [emails, calls, meetings, followUps] = await Promise.all([
    db
      .prepare(
        `SELECT e.occurred_at AS at, e.type, e.step, lc.name AS campaign FROM email_events e
           LEFT JOIN lemlist_campaigns lc ON lc.client_id = e.client_id AND lc.id = e.campaign_id
          WHERE e.prospect_id = ? AND e.client_id = ? ORDER BY e.occurred_at DESC LIMIT 200`,
      )
      .bind(prospectId, clientId)
      .all<{ at: string; type: string; step: number | null; campaign: string | null }>(),
    db
      .prepare("SELECT called_at AS at, answered, duration_s, outcome FROM calls WHERE prospect_id = ? AND client_id = ? ORDER BY called_at DESC LIMIT 200")
      .bind(prospectId, clientId)
      .all<{ at: string; answered: number; duration_s: number; outcome: string | null }>(),
    db
      .prepare("SELECT coalesce(call_at, created_at) AS at, meeting_at, status FROM meetings WHERE prospect_id = ? AND client_id = ?")
      .bind(prospectId, clientId)
      .all<{ at: string; meeting_at: string; status: string }>(),
    db
      .prepare("SELECT created_at AS at, kind, due_date, reason FROM follow_ups WHERE prospect_id = ? AND client_id = ?")
      .bind(prospectId, clientId)
      .all<{ at: string; kind: string; due_date: string | null; reason: string | null }>(),
  ]);
  const items: HistoryItem[] = [
    ...emails.results.map((e) => ({
      at: e.at,
      kind: "email" as const,
      label: EMAIL_LABELS[e.type] ?? e.type,
      detail: [e.campaign, e.type === "sent" && e.step != null ? `étape ${e.step + 1}` : null].filter(Boolean).join(" · ") || null,
    })),
    ...calls.results.map((c) => ({
      at: c.at,
      kind: "call" as const,
      label: c.answered ? "Appel (décroché)" : "Appel (pas de réponse)",
      detail: [c.answered ? `${Math.max(1, Math.round(c.duration_s / 60))} min` : null, c.outcome].filter(Boolean).join(" · ") || null,
    })),
    ...meetings.results.map((m) => ({
      at: m.at,
      kind: "meeting" as const,
      label: m.status === "cancelled" ? "Rendez-vous annulé" : "Rendez-vous pris",
      detail: null,
    })),
    ...followUps.results.map((f) => ({
      at: f.at,
      kind: "follow_up" as const,
      label: f.kind === "callback" ? "À recontacter" : "Demande d'informations par e-mail",
      detail: [f.due_date ? `à rappeler vers le ${f.due_date.split("-").reverse().join("/")}` : null, f.reason].filter(Boolean).join(" · ") || null,
    })),
  ];
  return items.sort((x, y) => (x.at < y.at ? 1 : -1));
}

export interface FollowUpRow {
  id: string;
  kind: "callback" | "email_request";
  due_date: string | null;
  reason: string | null;
  created_at: string;
  first_name: string | null;
  last_name: string | null;
  company: string | null;
  email: string | null;
  phone: string | null;
  prospect_id: string;
}

export async function listFollowUps(db: Db, clientId: string, kind: "callback" | "email_request"): Promise<FollowUpRow[]> {
  const { results } = await db
    .prepare(
      `SELECT f.id, f.kind, f.due_date, f.reason, f.created_at, p.first_name, p.last_name, p.company, p.email, p.phone, f.prospect_id
         FROM follow_ups f JOIN prospects p ON p.id = f.prospect_id
        WHERE f.client_id = ? AND f.kind = ?
        ORDER BY ${kind === "callback" ? "coalesce(f.due_date, '9999') ASC" : "f.created_at DESC"} LIMIT 2000`,
    )
    .bind(clientId, kind)
    .all<FollowUpRow>();
  return results;
}

/** Search and date filter of a follow-up list, shared by the page and its CSV export so both show the same rows.
 *  The date is the callback date for « À recontacter » and the day it was noted for « Demandes de mail ». */
export function filterFollowUps(all: FollowUpRow[], kind: "callback" | "email_request", sp: URLSearchParams) {
  const search = (sp.get("q") ?? "").trim().slice(0, 100);
  const needle = foldText(search);
  const period = customRange(sp.get("du") || sp.get("au"), sp.get("au") || sp.get("du"));
  const rows = all.filter((r) => {
    const d = kind === "callback" ? r.due_date : localDate(r.created_at);
    return (
      (!needle || foldText([r.first_name, r.last_name, r.company, r.email, r.phone, r.reason].filter(Boolean).join(" ")).includes(needle)) &&
      (!period || (!!d && d >= period.fromDate && d <= period.toDate))
    );
  });
  // The same filter as a query string, for the export link.
  const query = new URLSearchParams();
  if (search) query.set("q", search);
  if (period) (query.set("du", period.fromDate), query.set("au", period.toDate));
  return { rows, search, period, filtered: !!(needle || period), query: query.toString() };
}

// ---------------------------------------------------------------------------------------------
// Setters: "À traiter" (Lemlist interested leads) and meeting confirmation.

export interface TriageRow {
  prospect_id: string;
  client_id: string;
  client_name: string;
  first_name: string | null;
  last_name: string | null;
  company: string | null;
  email: string | null;
  phone: string | null;
  job_title: string | null;
  interested_at: string;
  campaign: string | null;
  /** Where the lead comes from: a Lemlist "intéressé" or a Flunter call with a success outcome. */
  origin: "lemlist" | "flunter";
  outcome: string | null;
}

/**
 * Leads to confirm, without a meeting yet and not dismissed: the latest Lemlist verdict is "intéressé",
 * or a Flunter call ended with a "success" outcome (Flunter gives no meeting date, so the setter adds it).
 * Neither is a meeting: a lead leaves this list only when a setter confirms a real booking.
 */
export async function listToTriage(db: Db): Promise<TriageRow[]> {
  const { results: fromCalls } = await db
    .prepare(
      `SELECT p.id AS prospect_id, p.client_id, c.name AS client_name, p.first_name, p.last_name, p.company, p.email, p.phone, p.job_title,
              k.called_at AS interested_at, k.campaign_label AS campaign, 'flunter' AS origin, k.outcome
         FROM calls k
         JOIN prospects p ON p.id = k.prospect_id AND p.client_id = k.client_id
         JOIN clients c ON c.id = p.client_id AND c.status = 'active'
        WHERE k.source = 'flunter' AND k.outcome_group = 'success' AND p.dismissed_at IS NULL
          AND k.called_at = (SELECT max(x.called_at) FROM calls x WHERE x.prospect_id = p.id AND x.source = 'flunter' AND x.outcome_group = 'success')
          AND NOT EXISTS (SELECT 1 FROM meetings m WHERE m.prospect_id = p.id AND m.status <> 'cancelled')
        GROUP BY p.id
        ORDER BY k.called_at DESC LIMIT 300`,
    )
    .all<TriageRow>();
  const fromEmail = await listInterested(db);
  const seen = new Set(fromCalls.map((r) => r.prospect_id));
  return [...fromCalls, ...fromEmail.filter((r) => !seen.has(r.prospect_id))].sort((a, b) => (a.interested_at < b.interested_at ? 1 : -1));
}

async function listInterested(db: Db): Promise<TriageRow[]> {
  const { results } = await db
    .prepare(
      `SELECT p.id AS prospect_id, p.client_id, c.name AS client_name, p.first_name, p.last_name, p.company, p.email, p.phone, p.job_title,
              e.occurred_at AS interested_at, lc.name AS campaign, 'lemlist' AS origin, NULL AS outcome
         FROM email_events e
         JOIN prospects p ON p.id = e.prospect_id
         JOIN clients c ON c.id = p.client_id AND c.status = 'active'
         LEFT JOIN lemlist_campaigns lc ON lc.client_id = e.client_id AND lc.id = e.campaign_id
        WHERE e.type = 'interested' AND p.dismissed_at IS NULL
          AND e.occurred_at = (SELECT max(x.occurred_at) FROM email_events x WHERE x.prospect_id = p.id AND x.type = 'interested')
          AND NOT EXISTS (SELECT 1 FROM email_events n WHERE n.prospect_id = p.id AND n.type = 'not_interested' AND n.occurred_at > e.occurred_at)
          AND NOT EXISTS (SELECT 1 FROM meetings m WHERE m.prospect_id = p.id AND m.status <> 'cancelled')
        GROUP BY p.id
        ORDER BY e.occurred_at DESC LIMIT 300`,
    )
    .all<TriageRow>();
  return results;
}

/** A setter confirms a meeting booked in the client's calendar. The client comes from the prospect. */
export async function confirmMeeting(
  db: Db,
  setterUserId: string,
  input: { prospectId: string; date: string; time: string; timezone?: string; note?: string },
): Promise<string> {
  // Meetings are booked in Brussels time (the time zone field was removed from the form, Guillaume 24/12/2026).
  const timezone = input.timezone || TZ;
  if (!isValidTimezone(timezone)) throw new MeetingError("Fuseau horaire invalide.");
  let meetingAt: string;
  try {
    meetingAt = zonedToUtc(input.date, input.time, timezone);
  } catch {
    throw new MeetingError("Indique la date et l'heure du rendez-vous.");
  }
  const p = await db
    .prepare("SELECT p.id, p.client_id FROM prospects p JOIN clients c ON c.id = p.client_id AND c.status = 'active' WHERE p.id = ?")
    .bind(input.prospectId)
    .first<{ id: string; client_id: string }>();
  if (!p) throw new MeetingError("Prospect introuvable.");
  // The Flunter call that booked it: its date, summary, recording. A call with a success outcome counts whatever its
  // age (the lead waits in À traiter until a setter confirms, sometimes for weeks); otherwise the best call of the last 14 days.
  const call = await db
    .prepare(
      `SELECT called_at, summary, recording_url FROM calls
        WHERE prospect_id = ? AND client_id = ? AND source = 'flunter' AND (outcome_group = 'success' OR called_at >= ?)
        ORDER BY coalesce(outcome_group = 'success', 0) DESC, answered DESC, called_at DESC LIMIT 1`,
    )
    .bind(p.id, p.client_id, new Date(Date.now() - 14 * 86_400_000).toISOString())
    .first<{ called_at: string; summary: string | null; recording_url: string | null }>();
  const id = crypto.randomUUID();
  const res = await db
    .prepare(
      `INSERT OR IGNORE INTO meetings (id, client_id, prospect_id, setter_user_id, source, call_at, meeting_at, timezone, call_summary, recording_url, setter_note)
       VALUES (?, ?, ?, ?, 'manual', ?, ?, ?, ?, ?, ?)`,
    )
    .bind(id, p.client_id, p.id, setterUserId, call?.called_at ?? nowIso(), meetingAt, timezone, call?.summary ?? null, call?.recording_url ?? null, input.note?.trim().slice(0, 1000) || null)
    .run();
  if (!res.meta.changes) throw new MeetingError("Ce rendez-vous est déjà enregistré.");
  return id;
}

/**
 * An admin adds a meeting by hand, for a lead who booked by email (no call to confirm in À traiter). The prospect is
 * found by email among the client's prospects, never in another client. The meeting is marked as added by this admin.
 */
export async function addMeetingByHand(
  db: Db,
  adminUserId: string,
  input: { clientId: string; email: string; date: string; time: string; timezone: string; setterUserId?: string; bookedOn?: string; note?: string },
): Promise<string> {
  if (!isValidTimezone(input.timezone)) throw new MeetingError("Fuseau horaire invalide.");
  let meetingAt: string;
  let bookedAt = nowIso();
  try {
    meetingAt = zonedToUtc(input.date, input.time, input.timezone);
    // A day, not a time: noon that day, or now when that is still to come (booked this morning).
    if (input.bookedOn) bookedAt = [zonedToUtc(input.bookedOn, "12:00", input.timezone), bookedAt].sort()[0];
  } catch {
    throw new MeetingError("Indique des dates valides.");
  }
  if (input.bookedOn && input.bookedOn > localDate(new Date(), input.timezone)) {
    throw new MeetingError("La date de prise du rendez-vous ne peut pas être dans le futur.");
  }
  const client = await db.prepare("SELECT 1 FROM clients WHERE id = ? AND status = 'active'").bind(input.clientId).first();
  if (!client) throw new MeetingError("Client introuvable ou archivé.");
  const email = input.email.trim().toLowerCase();
  if (!email.includes("@")) throw new MeetingError("Indique l'e-mail du prospect.");
  const p = await db
    .prepare("SELECT min(id) AS id FROM prospects INDEXED BY prospects_email WHERE lower(email) = ? AND client_id = ?")
    .bind(email, input.clientId)
    .first<{ id: string | null }>();
  if (!p?.id) throw new MeetingError("Aucun prospect de ce client n'a cet e-mail. Vérifie l'adresse, ou attends la prochaine synchronisation Lemlist.");
  const setter = input.setterUserId || null;
  if (setter && !(await db.prepare("SELECT 1 FROM users WHERE id = ? AND role = 'setter' AND active = 1").bind(setter).first())) {
    throw new MeetingError("Setter introuvable.");
  }
  const id = crypto.randomUUID();
  const res = await db
    .prepare(
      `INSERT OR IGNORE INTO meetings (id, client_id, prospect_id, setter_user_id, source, call_at, meeting_at, timezone, call_summary, added_by)
       VALUES (?, ?, ?, ?, 'manual', ?, ?, ?, ?, ?)`,
    )
    .bind(id, input.clientId, p.id, setter, bookedAt, meetingAt, input.timezone, input.note?.trim().slice(0, 1000) || null, adminUserId)
    .run();
  if (!res.meta.changes) throw new MeetingError("Ce rendez-vous est déjà enregistré.");
  return id;
}

export async function dismissProspect(db: Db, prospectId: string): Promise<void> {
  await db.prepare("UPDATE prospects SET dismissed_at = ? WHERE id = ?").bind(nowIso(), prospectId).run();
}

/** Admin correction when a meeting is moved or cancelled in the client's calendar (no calendar sync in V1). */
export async function updateMeetingSchedule(
  db: Db,
  meetingId: string,
  input: { status: string; date?: string; time?: string },
): Promise<void> {
  const m = await db.prepare("SELECT timezone FROM meetings WHERE id = ?").bind(meetingId).first<{ timezone: string }>();
  if (!m) throw new MeetingError("Rendez-vous introuvable.");
  if (input.status === "cancelled") {
    await db.prepare("UPDATE meetings SET status = 'cancelled', updated_at = ? WHERE id = ?").bind(nowIso(), meetingId).run();
    return;
  }
  if (input.status === "active") {
    await db.prepare("UPDATE meetings SET status = 'active', updated_at = ? WHERE id = ?").bind(nowIso(), meetingId).run();
    return;
  }
  if (input.status !== "moved") throw new MeetingError("Statut invalide.");
  let at: string;
  try {
    at = zonedToUtc(input.date ?? "", input.time ?? "", m.timezone);
  } catch {
    throw new MeetingError("Indique la nouvelle date et l'heure.");
  }
  // A new date needs a new confirmation call.
  await db.prepare("UPDATE meetings SET status = 'moved', meeting_at = ?, confirmation = NULL, confirmation_at = NULL, updated_at = ? WHERE id = ?").bind(at, nowIso(), meetingId).run();
}

/**
 * A setter corrects one of their own meetings: a wrong date or time ("fix", the status stays), a meeting moved by the
 * prospect, or a cancellation. Never the client's verdict, and not once the client has given it (an admin can still
 * correct then). Proposed to Guillaume on 24/12/2026.
 */
export async function correctOwnMeeting(
  db: Db,
  setterUserId: string,
  meetingId: string,
  input: { action: string; date?: string; time?: string },
): Promise<void> {
  const m = await db
    .prepare("SELECT timezone, qualification, attendance FROM meetings WHERE id = ? AND setter_user_id = ?")
    .bind(meetingId, setterUserId)
    .first<{ timezone: string; qualification: string | null; attendance: string | null }>();
  if (!m) throw new MeetingError("Rendez-vous introuvable.");
  if (m.qualification || m.attendance) throw new MeetingError("Le client a déjà donné son avis sur ce rendez-vous : demande à un admin de le corriger.");
  if (input.action === "cancelled" || input.action === "active" || input.action === "moved") {
    return updateMeetingSchedule(db, meetingId, { status: input.action, date: input.date, time: input.time });
  }
  if (input.action !== "fix") throw new MeetingError("Action invalide.");
  let at: string;
  try {
    at = zonedToUtc(input.date ?? "", input.time ?? "", m.timezone);
  } catch {
    throw new MeetingError("Indique la date et l'heure du rendez-vous.");
  }
  try {
    await db.prepare("UPDATE meetings SET meeting_at = ?, confirmation = NULL, confirmation_at = NULL, updated_at = ? WHERE id = ?").bind(at, nowIso(), meetingId).run();
  } catch {
    throw new MeetingError("Ce prospect a déjà un rendez-vous à cette date et cette heure.");
  }
}

/** Result of the confirmation call the day before a meeting ("" clears it). Setters and admins, any client. */
export async function setConfirmation(db: Db, meetingId: string, value: string): Promise<void> {
  const v = value in CONFIRMATIONS ? value : null;
  if (value && !v) throw new MeetingError("Résultat invalide.");
  const res = await db
    .prepare("UPDATE meetings SET confirmation = ?, confirmation_at = ?, updated_at = ? WHERE id = ? AND status <> 'cancelled'")
    .bind(v, v ? nowIso() : null, nowIso(), meetingId)
    .run();
  if (!res.meta.changes) throw new MeetingError("Rendez-vous introuvable ou annulé.");
}

export interface CallbackRow {
  id: string;
  due_date: string | null;
  reason: string | null;
  client_name: string;
  first_name: string | null;
  last_name: string | null;
  company: string | null;
  email: string | null;
  phone: string | null;
}

/** « Mes rappels »: the open Flunter callbacks assigned to this setter (their Flunter user), soonest first. */
export async function listSetterCallbacks(db: Db, setterUserId: string): Promise<CallbackRow[]> {
  const { results } = await db
    .prepare(
      `SELECT f.id, f.due_date, f.reason, c.name AS client_name, p.first_name, p.last_name, p.company, p.email, p.phone
         FROM follow_ups f
         JOIN setters s ON s.flunter_user_id = f.flunter_user_id AND s.user_id = ?
         JOIN prospects p ON p.id = f.prospect_id
         JOIN clients c ON c.id = f.client_id AND c.status = 'active'
        WHERE f.kind = 'callback' AND f.source = 'flunter'
        ORDER BY coalesce(f.due_date, '9999') ASC LIMIT 500`,
    )
    .bind(setterUserId)
    .all<CallbackRow>();
  return results;
}

// ---------------------------------------------------------------------------------------------
// Admin: calls not attributed to a client ("À attribuer").

export async function listUnattributedCalls(db: Db) {
  const { results } = await db
    .prepare(
      `SELECT k.id, k.called_at, k.campaign_label, k.contact_label, k.contact_email, k.answered, k.duration_s, k.outcome, u.name AS setter_name
         FROM calls k LEFT JOIN users u ON u.id = k.setter_user_id
        WHERE k.client_id IS NULL ORDER BY k.called_at DESC LIMIT 500`,
    )
    .all<{
      id: string;
      called_at: string;
      campaign_label: string | null;
      contact_label: string | null;
      contact_email: string | null;
      answered: number;
      duration_s: number;
      outcome: string | null;
      setter_name: string | null;
    }>();
  return results;
}

export async function attributeCall(db: Db, callId: string, clientId: string): Promise<void> {
  const c = await db.prepare("SELECT 1 FROM clients WHERE id = ? AND status = 'active'").bind(clientId).first();
  if (!c) throw new MeetingError("Client introuvable.");
  const call = await db
    .prepare("SELECT contact_email, contact_label FROM calls WHERE id = ? AND client_id IS NULL")
    .bind(callId)
    .first<{ contact_email: string | null; contact_label: string | null }>();
  if (!call) throw new MeetingError("Cet appel est déjà attribué.");
  // The call joins the client's prospect with the same email, or a new prospect (source flunter) is made for it,
  // so it shows in that prospect's history and counts in the per-lead numbers.
  let prospectId: string | null = null;
  if (call.contact_email || call.contact_label) {
    prospectId = call.contact_email
      ? ((await db.prepare("SELECT min(id) AS id FROM prospects WHERE client_id = ? AND lower(email) = ?").bind(clientId, call.contact_email).first<{ id: string | null }>())?.id ?? null)
      : null;
    if (!prospectId) {
      prospectId = crypto.randomUUID();
      await db
        .prepare("INSERT INTO prospects (id, client_id, source, first_name, email) VALUES (?, ?, 'flunter', ?, ?)")
        .bind(prospectId, clientId, call.contact_label, call.contact_email)
        .run();
    }
  }
  const res = await db
    .prepare("UPDATE calls SET client_id = ?, prospect_id = coalesce(prospect_id, ?) WHERE id = ? AND client_id IS NULL")
    .bind(clientId, prospectId, callId)
    .run();
  if (!res.meta.changes) throw new MeetingError("Cet appel est déjà attribué.");
  // The same person's other waiting calls go with it (later ones match the prospect's email automatically).
  if (call.contact_email) {
    await db
      .prepare("UPDATE calls SET client_id = ?, prospect_id = coalesce(prospect_id, ?) WHERE client_id IS NULL AND contact_email = ?")
      .bind(clientId, prospectId, call.contact_email)
      .run();
  }
}
