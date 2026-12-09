// The ONLY way client pages read data. Every query is filtered by the client of the
// logged-in user (from the server session), never by an id taken from the URL or a form.
// A client therefore cannot see another client's data, even by editing a URL.
// Events not attributed to a client yet (client_id NULL) are never returned here.
// Covered by tests/isolation.test.ts: add a test there for every new method.

import type { Db } from "./db.ts";
import type { SessionUser } from "./auth.ts";

export class ForbiddenScope extends Error {}

export function clientScope(db: Db, user: SessionUser | null) {
  if (!user || user.role !== "client" || !user.clientId) throw new ForbiddenScope("clientScope requires a logged-in client user");
  const clientId = user.clientId;

  return {
    clientId,

    client() {
      return db
        .prepare("SELECT id, name, mission_start_date FROM clients WHERE id = ? AND status = 'active'")
        .bind(clientId)
        .first<{ id: string; name: string; mission_start_date: string | null }>();
    },

    async missionSteps() {
      const { results } = await db
        .prepare("SELECT id, position, label, done_at FROM mission_steps WHERE client_id = ? ORDER BY position")
        .bind(clientId)
        .all<{ id: string; position: number; label: string; done_at: string | null }>();
      return results;
    },

    async events(opts: { provider?: "lemlist" | "flunter"; limit?: number } = {}) {
      const limit = Math.min(Math.max(opts.limit ?? 100, 1), 1000);
      const stmt = opts.provider
        ? db
            .prepare("SELECT id, provider, type, occurred_at, payload FROM provider_events WHERE client_id = ? AND provider = ? ORDER BY occurred_at DESC LIMIT ?")
            .bind(clientId, opts.provider, limit)
        : db
            .prepare("SELECT id, provider, type, occurred_at, payload FROM provider_events WHERE client_id = ? ORDER BY occurred_at DESC LIMIT ?")
            .bind(clientId, limit);
      const { results } = await stmt.all<{ id: string; provider: string; type: string; occurred_at: string; payload: string }>();
      return results;
    },

    async event(eventId: string) {
      return db
        .prepare("SELECT id, provider, type, occurred_at, payload FROM provider_events WHERE id = ? AND client_id = ?")
        .bind(eventId, clientId)
        .first<{ id: string; provider: string; type: string; occurred_at: string; payload: string }>();
    },
  };
}
