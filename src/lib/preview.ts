// "Voir le tableau de bord": an admin opens a client's or a setter's space exactly as they see it, read only.
// The preview is stored on the admin's own session (sessions.preview_client_id / preview_setter_id), never in
// the URL. The middleware applies it only on /client and /commercial, and only when the session user is an
// active admin; the admin area keeps the admin's own identity, so both tabs work side by side. In a preview,
// every request other than GET/HEAD is refused: nothing can be changed in the client's or setter's name.

import type { Db } from "./db.ts";
import { sha256Hex } from "./crypto.ts";
import type { SessionUser } from "./auth.ts";

export type PreviewKind = "client" | "setter";
export class PreviewError extends Error {}

/** Id given to the stand-in client user of a preview: it matches no real user, so nothing can be written as someone. */
export const PREVIEW_CLIENT_USER_ID = "apercu";

export function isReadOnlyMethod(method: string): boolean {
  return method === "GET" || method === "HEAD";
}

async function adminSession(db: Db, token: string): Promise<string> {
  const row = token
    ? await db
        .prepare("SELECT s.token_hash FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ? AND s.expires_at > ? AND u.active = 1 AND u.role = 'admin'")
        .bind(await sha256Hex(token), Date.now())
        .first<{ token_hash: string }>()
    : null;
  if (!row) throw new PreviewError("Réservé aux administrateurs.");
  return row.token_hash;
}

/** Starts (or switches) the admin's preview of a client or a setter. Returns the page to open. */
export async function startPreview(db: Db, token: string, kind: PreviewKind, targetId: string): Promise<string> {
  const hash = await adminSession(db, token);
  if (kind === "client") {
    const c = await db.prepare("SELECT id FROM clients WHERE id = ?").bind(targetId).first();
    if (!c) throw new PreviewError("Client introuvable.");
    await db.prepare("UPDATE sessions SET preview_client_id = ? WHERE token_hash = ?").bind(targetId, hash).run();
    return "/client";
  }
  const s = await db.prepare("SELECT id FROM users WHERE id = ? AND role = 'setter' AND active = 1").bind(targetId).first();
  if (!s) throw new PreviewError("Commercial introuvable ou désactivé.");
  await db.prepare("UPDATE sessions SET preview_setter_id = ? WHERE token_hash = ?").bind(targetId, hash).run();
  return "/commercial";
}

export async function endPreview(db: Db, token: string, kind: PreviewKind): Promise<void> {
  const hash = await adminSession(db, token);
  await db.prepare(`UPDATE sessions SET ${kind === "client" ? "preview_client_id" : "preview_setter_id"} = NULL WHERE token_hash = ?`).bind(hash).run();
}

/**
 * The user to show on /client (kind "client") or /commercial (kind "setter") for this admin session, or null
 * when the session is not an active admin's or has no preview there. A client preview uses a stand-in client
 * user (the client's space does not depend on which of its users is logged in); a setter preview uses the setter.
 */
export async function previewUser(db: Db, token: string, kind: PreviewKind): Promise<SessionUser | null> {
  if (!token) return null;
  const row = await db
    .prepare(
      `SELECT s.preview_client_id, s.preview_setter_id FROM sessions s JOIN users u ON u.id = s.user_id
        WHERE s.token_hash = ? AND s.expires_at > ? AND u.active = 1 AND u.role = 'admin'`,
    )
    .bind(await sha256Hex(token), Date.now())
    .first<{ preview_client_id: string | null; preview_setter_id: string | null }>();
  if (!row) return null;
  if (kind === "client") {
    if (!row.preview_client_id) return null;
    const c = await db.prepare("SELECT id, name FROM clients WHERE id = ?").bind(row.preview_client_id).first<{ id: string; name: string }>();
    return c ? { id: PREVIEW_CLIENT_USER_ID, email: "", name: c.name, role: "client", clientId: c.id } : null;
  }
  if (!row.preview_setter_id) return null;
  const u = await db
    .prepare("SELECT id, email, name FROM users WHERE id = ? AND role = 'setter' AND active = 1")
    .bind(row.preview_setter_id)
    .first<{ id: string; email: string; name: string }>();
  return u ? { id: u.id, email: u.email, name: u.name, role: "setter", clientId: null } : null;
}
