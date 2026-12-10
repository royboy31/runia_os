// Weekly client email (Monday morning): last week's numbers, the coming week's meetings and how
// many past meetings still wait for the client's opinion. Sent by the Monday cron in src/worker.ts
// only when email is configured and WEEKLY_EMAIL is "on". At most once per client and week.

import type { Db } from "./db.ts";
import { emailTotals, phoneTotals, type EmailTotals, type PhoneTotals } from "./reporting.ts";
import { listMeetings, prospectName, type MeetingRow } from "./meetings.ts";
import { addDays, daysRange, frDateTime, localDate } from "./time.ts";
import { button, esc, layout, sendMail, type Mail, type MailConfig, type Recipient } from "./mail.ts";

export interface WeeklyReport {
  clientId: string;
  clientName: string;
  week: string; // Monday of the reported week (YYYY-MM-DD)
  email: EmailTotals;
  phone: PhoneTotals;
  upcoming: MeetingRow[];
  awaitingFeedback: number;
}

/** Monday of the week before the one containing `now` (Brussels). */
export function previousWeek(now: Date = new Date()): string {
  const today = localDate(now);
  const weekday = (new Date(`${today}T12:00:00Z`).getUTCDay() + 6) % 7;
  return addDays(addDays(today, -weekday), -7);
}

export async function weeklyReport(db: Db, clientId: string, now: Date = new Date()): Promise<WeeklyReport | null> {
  const client = await db.prepare("SELECT name FROM clients WHERE id = ?").bind(clientId).first<{ name: string }>();
  if (!client) return null;
  const week = previousWeek(now);
  const range = daysRange(week, addDays(week, 6));
  const today = localDate(now);
  const [email, phone, upcoming, awaiting] = await Promise.all([
    emailTotals(db, clientId, range),
    phoneTotals(db, clientId, range),
    listMeetings(db, { clientId, range: daysRange(today, addDays(today, 6)), when: "all" }),
    db
      .prepare(
        "SELECT count(*) AS n FROM meetings WHERE client_id = ? AND status <> 'cancelled' AND meeting_at < ? AND (qualification IS NULL OR attendance IS NULL)",
      )
      .bind(clientId, now.toISOString())
      .first<{ n: number }>(),
  ]);
  return {
    clientId,
    clientName: client.name,
    week,
    email,
    phone,
    upcoming: upcoming.filter((m) => m.status !== "cancelled" && m.meeting_at >= now.toISOString()).reverse(),
    awaitingFeedback: awaiting?.n ?? 0,
  };
}

const frDay = (date: string) =>
  new Date(`${date}T12:00:00Z`).toLocaleDateString("fr-BE", { day: "numeric", month: "long", timeZone: "UTC" });

export function weeklyMail(r: WeeklyReport, appUrl: string): Mail {
  const period = `du ${frDay(r.week)} au ${frDay(addDays(r.week, 6))}`;
  const subject = `Runia · ta semaine ${period}`;
  const stats: [string, number][] = [
    ["Rendez-vous pris", r.phone.meetings],
    ["Appels passés", r.phone.calls],
    ["Appels décrochés", r.phone.answered],
    ["E-mails envoyés", r.email.sent],
    ["Prospects qui ont ouvert", r.email.opened],
    ["Prospects qui ont répondu", r.email.replied],
  ];
  const cells = stats
    .map(
      ([label, n]) =>
        `<tr><td style="padding:7px 0;border-bottom:1px solid #e7e3da">${esc(label)}</td><td align="right" style="padding:7px 0;border-bottom:1px solid #e7e3da;font-weight:bold">${n}</td></tr>`,
    )
    .join("");
  const meetingsHtml = r.upcoming.length
    ? `<ul style="padding-left:18px;margin:8px 0">${r.upcoming
        .map((m) => `<li>${esc(frDateTime(m.meeting_at, m.timezone))} · ${esc(prospectName(m))}${m.company ? ` (${esc(m.company)})` : ""}</li>`)
        .join("")}</ul>`
    : `<p style="color:#6b665f;margin:8px 0">Pas de rendez-vous prévu cette semaine pour l'instant.</p>`;
  const feedback = r.awaitingFeedback
    ? `<p style="background:#fff7ed;border:1px solid #fed7aa;border-radius:8px;padding:10px 12px"><strong>${r.awaitingFeedback} rendez-vous</strong> attend${r.awaitingFeedback > 1 ? "ent" : ""} ton avis (qualifié ? honoré ?). Ça nous aide à mieux cibler.</p>`
    : "";
  const html = layout(
    subject,
    `<p>Bonjour,</p><p>Voici ce que Runia a fait pour <strong>${esc(r.clientName)}</strong> ${esc(period)}.</p>
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="font-size:15px">${cells}</table>
<p style="margin:22px 0 0"><strong>Tes rendez-vous des 7 prochains jours</strong></p>${meetingsHtml}${feedback}
${button(`${appUrl}/client`, "Ouvrir mon tableau de bord")}`,
  );
  const text = [
    `Bonjour,`,
    ``,
    `Voici ce que Runia a fait pour ${r.clientName} ${period} :`,
    ...stats.map(([l, n]) => `- ${l} : ${n}`),
    ``,
    `Tes rendez-vous des 7 prochains jours :`,
    ...(r.upcoming.length ? r.upcoming.map((m) => `- ${frDateTime(m.meeting_at, m.timezone)} · ${prospectName(m)}${m.company ? ` (${m.company})` : ""}`) : ["- aucun pour l'instant"]),
    ...(r.awaitingFeedback ? [``, `${r.awaitingFeedback} rendez-vous attend(ent) ton avis.`] : []),
    ``,
    `Ton tableau de bord : ${appUrl}/client`,
  ].join("\n");
  return { subject, html, text };
}

/** Active users of a client (the weekly email's recipients). */
export async function clientRecipients(db: Db, clientId: string): Promise<Recipient[]> {
  const { results } = await db
    .prepare("SELECT email, name FROM users WHERE client_id = ? AND role = 'client' AND active = 1 AND password_hash IS NOT NULL ORDER BY email")
    .bind(clientId)
    .all<Recipient>();
  return results;
}

/**
 * Sends last week's email to every active client with at least one user who set a password.
 * The (client, week) row is claimed before sending, so a retried run never sends twice; if the
 * send fails the claim is removed so the next hourly Monday run (until 11:00 UTC) tries again.
 */
export async function sendWeeklyEmails(
  db: Db,
  cfg: MailConfig,
  appUrl: string,
  opts: { now?: Date; fetchFn?: typeof fetch } = {},
): Promise<{ client: string; sent: number; error?: string }[]> {
  const now = opts.now ?? new Date();
  const week = previousWeek(now);
  const { results: clients } = await db.prepare("SELECT id FROM clients WHERE status = 'active' ORDER BY name").all<{ id: string }>();
  const out: { client: string; sent: number; error?: string }[] = [];
  for (const { id } of clients) {
    const to = await clientRecipients(db, id);
    if (!to.length) continue;
    const claim = await db
      .prepare("INSERT OR IGNORE INTO weekly_emails (client_id, week, recipients, sent_at) VALUES (?, ?, ?, ?)")
      .bind(id, week, to.length, now.toISOString())
      .run();
    if (!claim.meta.changes) continue;
    try {
      const report = (await weeklyReport(db, id, now))!;
      await sendMail(cfg, to, weeklyMail(report, appUrl), opts.fetchFn);
      out.push({ client: id, sent: to.length });
    } catch (e) {
      await db.prepare("DELETE FROM weekly_emails WHERE client_id = ? AND week = ?").bind(id, week).run();
      out.push({ client: id, sent: 0, error: e instanceof Error ? e.message : String(e) });
    }
  }
  return out;
}
