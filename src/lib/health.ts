// "Santé" page for admins: is the Lemlist sync running, did it fail, are emails on, what is waiting.

import type { Db } from "./db.ts";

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
                (SELECT count(*) FROM flunter_account) AS flunter_key,
                (SELECT count(*) FROM allo_account) AS allo_key`,
      )
      .bind(iso, weekAgo)
      .first<{ unattributed: number; feedback_late: number; last_cron: string | null; pending_invites: number; flunter_calls: number; flunter_key: number; allo_key: number }>(),
    db.prepare("SELECT max(sent_at) AS last, count(*) AS n FROM weekly_emails").first<{ last: string | null; n: number }>(),
  ]);
  return { clients: clients.results, counts: counts!, weekly: weekly! };
}
