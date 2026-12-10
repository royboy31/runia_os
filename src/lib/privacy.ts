// Erasure (GDPR): delete everything about a client who left, or one prospect who asked to be
// forgotten. Admin pages only. Both are permanent; the pages ask for explicit confirmation.

import type { Db } from "./db.ts";
import { AdminError } from "./admin.ts";

/**
 * Deletes an archived client and everything attached to it: its users (and their sessions and
 * links), prospects, email activity, calls, meetings, follow-ups, Lemlist key and sync state.
 * The admin must type the client's exact name. Returns how many prospects were deleted.
 */
export async function deleteClientForever(db: Db, clientId: string, typedName: string): Promise<{ prospects: number }> {
  const c = await db.prepare("SELECT name, status FROM clients WHERE id = ?").bind(clientId).first<{ name: string; status: string }>();
  if (!c) throw new AdminError("Client introuvable.");
  if (c.status !== "archived") throw new AdminError("Archive d'abord le client : seul un client archivé peut être supprimé.");
  if (typedName.trim() !== c.name) throw new AdminError("Tape exactement le nom du client pour confirmer.");
  const n = await db.prepare("SELECT count(*) AS n FROM prospects WHERE client_id = ?").bind(clientId).first<{ n: number }>();
  await db.batch([
    db.prepare("DELETE FROM email_log WHERE client_id = ?").bind(clientId),
    db.prepare("DELETE FROM users WHERE client_id = ?").bind(clientId), // sessions and links cascade
    db.prepare("DELETE FROM clients WHERE id = ?").bind(clientId), // everything else cascades
  ]);
  return { prospects: n?.n ?? 0 };
}

/**
 * Deletes one prospect with its email activity, calls, meetings and follow-ups.
 * It must also be deleted in Lemlist, or a new activity would bring the person back.
 */
export async function deleteProspectForever(db: Db, prospectId: string): Promise<{ clientId: string }> {
  const p = await db.prepare("SELECT client_id FROM prospects WHERE id = ?").bind(prospectId).first<{ client_id: string }>();
  if (!p) throw new AdminError("Prospect introuvable.");
  await db.prepare("DELETE FROM prospects WHERE id = ?").bind(prospectId).run();
  return { clientId: p.client_id };
}
