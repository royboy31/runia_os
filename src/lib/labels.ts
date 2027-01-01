// French labels and badge styles shared by pages.

import type { MeetingRow, MeetingStage } from "./meetings.ts";

export const STAGE_LABEL: Record<MeetingStage, { text: string; hint: string; badge: string }> = {
  upcoming: { text: "À venir", hint: "rendez-vous pas encore passés", badge: "info" },
  awaiting: { text: "Avis du client attendu", hint: "passés, qualification ou présence à indiquer", badge: "warn" },
  billable: { text: "Qualifiés et honorés", hint: "comptent pour Runia", badge: "ok" },
  not_qualified: { text: "Pas qualifiés", hint: "selon le client", badge: "danger" },
  no_show: { text: "No-show", hint: "le prospect n'est pas venu", badge: "danger" },
  cancelled: { text: "Annulés", hint: "", badge: "" },
};

export const STATUS_LABEL: Record<MeetingRow["status"], string> = { active: "Confirmé", moved: "Déplacé", cancelled: "Annulé" };
export const STATUS_BADGE: Record<MeetingRow["status"], string> = { active: "ok", moved: "warn", cancelled: "" };

/** What the client sees of the confirmation call made the day before: only a « Confirmé » on a meeting still
 *  to come. « Pas joint » and « À déplacer » stay with setters and admins (Guillaume, feedback no. 23).
 *  The word is « Confirmé », not « Confirmé par téléphone » (Guillaume, 02/01/2027). Where the meeting's status
 *  badge already says « Confirmé », pages do not show it twice; the « Déplacé » badge stays. */
export const CALL_CONFIRMED = { text: "Confirmé", title: "Le prospect a confirmé sa présence lors de notre appel de la veille." };
export function callConfirmed(m: Pick<MeetingRow, "confirmation" | "status" | "meeting_at">, now = new Date().toISOString()): boolean {
  return m.confirmation === "confirmed" && m.status !== "cancelled" && m.meeting_at > now;
}

export function qualificationLabel(m: Pick<MeetingRow, "qualification">): { text: string; badge: string } {
  if (m.qualification === "qualified") return { text: "Qualifié", badge: "ok" };
  if (m.qualification === "not_qualified") return { text: "Pas qualifié", badge: "danger" };
  return { text: "À indiquer", badge: "" };
}

export function attendanceLabel(m: Pick<MeetingRow, "attendance" | "meeting_at" | "status">, now: string): { text: string; badge: string } {
  if (m.status === "cancelled") return { text: "—", badge: "" };
  if (m.attendance === "attended") return { text: "Honoré", badge: "ok" };
  if (m.attendance === "no_show") return { text: "No-show", badge: "danger" };
  if (m.meeting_at > now) return { text: "À venir", badge: "" };
  return { text: "À indiquer", badge: "warn" };
}

export const fmtInt = (n: number) => n.toLocaleString("fr-BE");
