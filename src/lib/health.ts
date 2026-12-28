// "Santé" page for admins: is the Lemlist sync running, did it fail, are emails on, what is waiting.
// Also the daily check: the same facts once a day, kept as a history, with an email to admins on a breakdown.

import type { Db } from "./db.ts";
import { button, esc, layout, MailError, sendMail, type Mail, type MailConfig } from "./mail.ts";
import { localDate } from "./time.ts";

export const SYNC_STALE_MS = 2 * 3600 * 1000; // cron runs every 30 min: 2 h without success is a problem

export interface ClientSyncHealth {
  id: string;
  name: string;
  has_key: number;
  last_run_at: string | null;
  last_ok_at: string | null;
  last_error: string | null;
  backfilling: number;
  events: number;
  latest_event_at: string | null;
}

export type Level = "ok" | "warn" | "danger";

export function syncLevel(c: ClientSyncHealth, now: number): { level: Level; text: string } {
  if (!c.has_key) return { level: "warn", text: "Pas de clé Lemlist" };
  if (!c.last_run_at) return { level: "warn", text: "Jamais synchronisé" };
  if (c.last_error) return { level: "danger", text: "Erreur au dernier passage" };
  if (!c.last_ok_at || now - Date.parse(c.last_ok_at) > SYNC_STALE_MS) return { level: "danger", text: "Pas de synchronisation réussie depuis plus de 2 h" };
  if (c.backfilling) return { level: "ok", text: "OK · historique en cours de copie" };
  return { level: "ok", text: "OK" };
}

export async function healthReport(db: Db, now: Date = new Date()) {
  const iso = now.toISOString();
  const weekAgo = new Date(now.getTime() - 7 * 86400_000).toISOString();
  const [clients, counts, weekly] = await Promise.all([
    db
      .prepare(
        `SELECT c.id, c.name, (c.lemlist_key_enc IS NOT NULL) AS has_key, s.last_run_at, s.last_ok_at, s.last_error,
                (s.backfill_offset IS NOT NULL) AS backfilling,
                (SELECT count(*) FROM email_events e WHERE e.client_id = c.id) AS events,
                (SELECT max(occurred_at) FROM email_events e WHERE e.client_id = c.id) AS latest_event_at
           FROM clients c LEFT JOIN lemlist_sync s ON s.client_id = c.id
          WHERE c.status = 'active' ORDER BY c.name COLLATE NOCASE`,
      )
      .all<ClientSyncHealth>(),
    db
      .prepare(
        `SELECT (SELECT count(*) FROM calls WHERE client_id IS NULL) AS unattributed,
                (SELECT count(*) FROM meetings WHERE status <> 'cancelled' AND meeting_at < ?1 AND meeting_at < ?2
                    AND (qualification IS NULL OR attendance IS NULL)) AS feedback_late,
                (SELECT max(last_run_at) FROM lemlist_sync) AS last_cron,
                (SELECT count(*) FROM users WHERE active = 1 AND password_hash IS NULL AND email NOT LIKE '%.invalid') AS pending_invites,
                (SELECT count(*) FROM calls WHERE source = 'flunter') AS flunter_calls,
                (SELECT count(*) FROM flunter_account) AS flunter_key`,
      )
      .bind(iso, weekAgo)
      .first<{ unattributed: number; feedback_late: number; last_cron: string | null; pending_invites: number; flunter_calls: number; flunter_key: number }>(),
    db.prepare("SELECT max(sent_at) AS last, count(*) AS n FROM weekly_emails").first<{ last: string | null; n: number }>(),
  ]);
  return { clients: clients.results, counts: counts!, weekly: weekly! };
}

// ---- Daily check: the same report, turned into a list of problems, stored once per day ----

export interface Problem {
  level: "warn" | "danger";
  text: string;
}

export interface DailyCheck {
  day: string;
  level: Level;
  problems: Problem[];
  checked_at: string;
  mailed_at: string | null;
}

const worst = (ps: Problem[]): Level => (ps.some((p) => p.level === "danger") ? "danger" : ps.length ? "warn" : "ok");

/**
 * What is wrong right now. "danger" = something automatic is broken (an admin must act);
 * "warn" = something waits for a person. Names of clients only, never prospect data.
 */
export async function findProblems(db: Db, now: Date = new Date()): Promise<Problem[]> {
  const r = await healthReport(db, now);
  const t = now.getTime();
  const out: Problem[] = [];
  const withKey = r.clients.filter((c) => c.has_key);
  if (withKey.length && (!r.counts.last_cron || t - Date.parse(r.counts.last_cron) > SYNC_STALE_MS))
    out.push({ level: "danger", text: "La synchronisation automatique Lemlist ne tourne plus depuis plus de 2 h." });
  for (const c of withKey) {
    const s = syncLevel(c, t);
    if (s.level === "danger") out.push({ level: "danger", text: `Lemlist · ${c.name} : ${s.text.toLowerCase()}.` });
  }
  const fl = await db.prepare("SELECT last_run_at, last_ok_at, last_error FROM flunter_account WHERE id = 1").first<{ last_run_at: string | null; last_ok_at: string | null; last_error: string | null }>();
  if (fl) {
    if (fl.last_error) out.push({ level: "danger", text: "Flunter : erreur au dernier passage." });
    else if (!fl.last_ok_at || t - Date.parse(fl.last_ok_at) > SYNC_STALE_MS) out.push({ level: "danger", text: "Flunter : pas de synchronisation réussie depuis plus de 2 h." });
  }
  const noKey = r.clients.filter((c) => !c.has_key).length;
  if (noKey) out.push({ level: "warn", text: `${noKey} client${noKey > 1 ? "s" : ""} actif${noKey > 1 ? "s" : ""} sans clé Lemlist.` });
  if (r.counts.unattributed) out.push({ level: "warn", text: `${r.counts.unattributed} appel${r.counts.unattributed > 1 ? "s" : ""} à attribuer à un client.` });
  if (r.counts.feedback_late) out.push({ level: "warn", text: `${r.counts.feedback_late} rendez-vous de plus de 7 jours sans avis du client.` });
  return out;
}

/** Runs the check once per Brussels day: returns the new check, or null when today's is already stored. */
export async function runDailyCheck(db: Db, now: Date = new Date()): Promise<DailyCheck | null> {
  const day = localDate(now);
  if (await db.prepare("SELECT 1 AS x FROM health_checks WHERE day = ?").bind(day).first()) return null;
  const problems = await findProblems(db, now);
  const check: DailyCheck = { day, level: worst(problems), problems, checked_at: now.toISOString(), mailed_at: null };
  const res = await db
    .prepare("INSERT OR IGNORE INTO health_checks (day, level, problems, checked_at) VALUES (?, ?, ?, ?)")
    .bind(day, check.level, JSON.stringify(problems), check.checked_at)
    .run();
  return res.meta.changes ? check : null; // another run stored it first
}

export async function recentChecks(db: Db, limit = 14): Promise<DailyCheck[]> {
  const { results } = await db
    .prepare("SELECT day, level, problems, checked_at, mailed_at FROM health_checks ORDER BY day DESC LIMIT ?")
    .bind(limit)
    .all<Omit<DailyCheck, "problems"> & { problems: string }>();
  return results.map((r) => ({ ...r, problems: JSON.parse(r.problems) as Problem[] }));
}

/** The alert email: only the "danger" lines lead, the rest follows as a reminder. */
export function healthAlertMail(check: DailyCheck, appUrl: string): Mail {
  const subject = "Runia OS : un contrôle quotidien a trouvé un problème";
  const line = (p: Problem) => `<li style="margin-bottom:6px">${p.level === "danger" ? "<strong>À corriger :</strong> " : ""}${esc(p.text)}</li>`;
  const sorted = [...check.problems].sort((a, b) => Number(b.level === "danger") - Number(a.level === "danger"));
  const html = layout(
    subject,
    `<p>Bonjour,</p><p>Le contrôle automatique de ce matin a trouvé :</p><ul style="padding-left:18px">${sorted.map(line).join("")}</ul>${button(`${appUrl}/admin/sante`, "Ouvrir la page Santé")}`,
  );
  const text = `Le contrôle automatique de Runia OS a trouvé :\n${sorted.map((p) => `- ${p.level === "danger" ? "À corriger : " : ""}${p.text}`).join("\n")}\n\n${appUrl}/admin/sante`;
  return { subject, html, text };
}

/**
 * The daily job: check once per day, and email the active admins when something automatic is broken
 * and email is configured. Without email the result still shows on the Santé page.
 */
/** The daily check waits for the morning in Brussels (07:00). Without this it would run at midnight, when the
 *  Brussels day starts, and an alert email would arrive in the night. */
export const isDailyCheckHour = (now: Date) =>
  Number(new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Brussels", hour: "2-digit", hourCycle: "h23" }).format(now)) >= 7;

export async function dailyHealth(db: Db, cfg: MailConfig | null, appUrl: string, now: Date = new Date(), send: typeof sendMail = sendMail): Promise<DailyCheck | null> {
  const check = await runDailyCheck(db, now);
  if (!check || check.level !== "danger" || !cfg) return check;
  const { results: admins } = await db
    .prepare("SELECT email, name FROM users WHERE role = 'admin' AND active = 1 AND password_hash IS NOT NULL AND email NOT LIKE '%.invalid'")
    .all<{ email: string; name: string }>();
  try {
    await send(cfg, admins, healthAlertMail(check, appUrl));
    check.mailed_at = now.toISOString();
    await db.prepare("UPDATE health_checks SET mailed_at = ? WHERE day = ?").bind(check.mailed_at, check.day).run();
  } catch (e) {
    if (!(e instanceof MailError)) throw e;
  }
  return check;
}
