// French labels and badge styles shared by pages.

import type { MeetingRow } from "./meetings.ts";

export const STATUS_LABEL: Record<MeetingRow["status"], string> = { active: "Confirmé", moved: "Déplacé", cancelled: "Annulé" };
export const STATUS_BADGE: Record<MeetingRow["status"], string> = { active: "ok", moved: "warn", cancelled: "" };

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
