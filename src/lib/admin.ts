// Admin operations: clients, users, invitations, mission timeline.
// Only call these from /admin pages (the middleware guarantees role = admin there).

import type { Db } from "./db.ts";
import type { Role } from "./auth.ts";
import { createAuthToken } from "./auth.ts";
import { encryptSecret } from "./crypto.ts";
import { checkLemlistKey } from "./lemlist.ts";

export const DEFAULT_MISSION_STEPS = ["Workshop", "Ciblage", "Rédaction", "Lancement", "Appels", "Bilan"];

export interface ClientRow {
  id: string;
  name: string;
  status: "active" | "archived";
  mission_start_date: string | null;
  lemlist_key_last4: string | null;
  lemlist_team_name: string | null;
  show_timeline: number; // 0: the mission timeline is hidden on the client's dashboard
  created_at: string;
}

export interface UserListRow {
  id: string;
  email: string;
  name: string;
  role: Role;
  client_id: string | null;
  client_name: string | null;
  has_password: number;
  active: number;
  last_login_at: string | null;
}

export class AdminError extends Error {}

const CLIENT_COLUMNS = "id, name, status, mission_start_date, lemlist_key_last4, lemlist_team_name, show_timeline, created_at";

export async function listClients(db: Db): Promise<ClientRow[]> {
  const { results } = await db.prepare(`SELECT ${CLIENT_COLUMNS} FROM clients ORDER BY status, name COLLATE NOCASE`).all<ClientRow>();
  return results;
}

export async function getClient(db: Db, id: string): Promise<ClientRow | null> {
  return db.prepare(`SELECT ${CLIENT_COLUMNS} FROM clients WHERE id = ?`).bind(id).first<ClientRow>();
}

const isIsoDate = (s: string) => /^\d{4}-\d{2}-\d{2}$/.test(s);

export async function createClient(db: Db, input: { name: string; missionStartDate?: string }): Promise<string> {
  const name = input.name.trim().replace(/\s+/g, " ");
  if (!name || name.length > 120) throw new AdminError("Donne un nom de client (120 caractères maximum).");
  const start = input.missionStartDate?.trim() || null;
  if (start && !isIsoDate(start)) throw new AdminError("Date de début invalide.");
  const id = crypto.randomUUID();
  await db.batch([
    db.prepare("INSERT INTO clients (id, name, mission_start_date) VALUES (?, ?, ?)").bind(id, name, start),
    ...DEFAULT_MISSION_STEPS.map((label, i) =>
      db.prepare("INSERT INTO mission_steps (id, client_id, position, label) VALUES (?, ?, ?, ?)").bind(crypto.randomUUID(), id, i + 1, label),
    ),
  ]);
  return id;
}

export async function updateClient(db: Db, id: string, input: { name: string; missionStartDate?: string; status: string }): Promise<void> {
  const name = input.name.trim().replace(/\s+/g, " ");
  if (!name || name.length > 120) throw new AdminError("Donne un nom de client (120 caractères maximum).");
  const start = input.missionStartDate?.trim() || null;
  if (start && !isIsoDate(start)) throw new AdminError("Date de début invalide.");
  if (input.status !== "active" && input.status !== "archived") throw new AdminError("Statut invalide.");
  await db.prepare("UPDATE clients SET name = ?, mission_start_date = ?, status = ? WHERE id = ?").bind(name, start, input.status, id).run();
}

/** Checks the key against Lemlist (read only), then stores it encrypted. Only the last 4 characters stay readable. */
export async function setLemlistKey(db: Db, encKey: string, clientId: string, rawKey: string, fetchFn: typeof fetch = fetch): Promise<string> {
  const key = rawKey.trim();
  if (key.length < 8 || key.length > 512 || /\s/.test(key)) throw new AdminError("Cette clé n'a pas le bon format. Vérifie que tu as copié la clé entière.");
  let team;
  try {
    team = await checkLemlistKey(key, fetchFn);
  } catch (e) {
    throw new AdminError((e as Error).message);
  }
  await db
    .prepare("UPDATE clients SET lemlist_key_enc = ?, lemlist_key_last4 = ?, lemlist_team_name = ? WHERE id = ?")
    .bind(await encryptSecret(encKey, key), key.slice(-4), team.teamName, clientId)
    .run();
  return team.teamName;
}

export async function listMissionSteps(db: Db, clientId: string) {
  const { results } = await db
    .prepare("SELECT id, position, label, done_at FROM mission_steps WHERE client_id = ? ORDER BY position")
    .bind(clientId)
    .all<{ id: string; position: number; label: string; done_at: string | null }>();
  return results;
}

export async function setMissionStepDone(db: Db, clientId: string, stepId: string, done: boolean): Promise<void> {
  await db
    .prepare("UPDATE mission_steps SET done_at = ? WHERE id = ? AND client_id = ?")
    .bind(done ? new Date().toISOString() : null, stepId, clientId)
    .run();
}

/** Shows or hides the mission timeline on the client's dashboard. The steps themselves are kept. */
export async function setTimelineVisible(db: Db, clientId: string, visible: boolean): Promise<void> {
  await db.prepare("UPDATE clients SET show_timeline = ? WHERE id = ?").bind(visible ? 1 : 0, clientId).run();
}

const USER_LIST_SQL = `SELECT u.id, u.email, u.name, u.role, u.client_id, c.name AS client_name,
       (u.password_hash IS NOT NULL) AS has_password, u.active, u.last_login_at
  FROM users u LEFT JOIN clients c ON c.id = u.client_id`;

export async function listUsers(db: Db, filter: { clientId?: string; staffOnly?: boolean } = {}): Promise<UserListRow[]> {
  if (filter.clientId) {
    const { results } = await db.prepare(`${USER_LIST_SQL} WHERE u.client_id = ? ORDER BY u.name COLLATE NOCASE`).bind(filter.clientId).all<UserListRow>();
    return results;
  }
  const where = filter.staffOnly ? "WHERE u.role IN ('admin', 'setter')" : "";
  const { results } = await db.prepare(`${USER_LIST_SQL} ${where} ORDER BY u.role, u.name COLLATE NOCASE`).all<UserListRow>();
  return results;
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Creates a user without a password and returns their invitation token (valid 7 days). */
export async function inviteUser(
  db: Db,
  input: { email: string; name: string; role: Role; clientId?: string | null },
): Promise<{ userId: string; token: string }> {
  const email = input.email.trim().toLowerCase();
  const name = input.name.trim().replace(/\s+/g, " ");
  if (!EMAIL_RE.test(email) || email.length > 200) throw new AdminError("Adresse e-mail invalide.");
  if (!name || name.length > 120) throw new AdminError("Donne le nom de la personne.");
  if (!["admin", "setter", "client"].includes(input.role)) throw new AdminError("Rôle invalide.");
  const clientId = input.role === "client" ? input.clientId || null : null;
  if (input.role === "client" && !clientId) throw new AdminError("Un utilisateur client doit être rattaché à un client.");
  if (clientId && !(await getClient(db, clientId))) throw new AdminError("Client introuvable.");
  if (await db.prepare("SELECT 1 FROM users WHERE email = ?").bind(email).first()) {
    throw new AdminError("Un utilisateur existe déjà avec cette adresse e-mail.");
  }
  const userId = crypto.randomUUID();
  const statements = [db.prepare("INSERT INTO users (id, email, name, role, client_id) VALUES (?, ?, ?, ?, ?)").bind(userId, email, name, input.role, clientId)];
  if (input.role === "setter") statements.push(db.prepare("INSERT INTO setters (user_id) VALUES (?)").bind(userId));
  await db.batch(statements);
  return { userId, token: await createAuthToken(db, userId, "invite") };
}

/** New link for a user: an invitation if they never set a password, otherwise a password reset. */
export async function createAccessLink(db: Db, userId: string): Promise<{ token: string; purpose: "invite" | "reset" }> {
  const row = await db.prepare("SELECT password_hash FROM users WHERE id = ? AND active = 1").bind(userId).first<{ password_hash: string | null }>();
  if (!row) throw new AdminError("Utilisateur introuvable ou désactivé.");
  const purpose = row.password_hash ? "reset" : "invite";
  return { token: await createAuthToken(db, userId, purpose), purpose };
}

/** Deactivating a user also closes their sessions and links. Admins cannot deactivate themselves. */
export async function setUserActive(db: Db, actingUserId: string, userId: string, active: boolean): Promise<void> {
  if (userId === actingUserId && !active) throw new AdminError("Tu ne peux pas désactiver ton propre compte.");
  const statements = [db.prepare("UPDATE users SET active = ? WHERE id = ?").bind(active ? 1 : 0, userId)];
  if (!active) {
    statements.push(db.prepare("DELETE FROM sessions WHERE user_id = ?").bind(userId));
    statements.push(db.prepare("DELETE FROM auth_tokens WHERE user_id = ?").bind(userId));
  }
  await db.batch(statements);
}

/** Link shown to the admin to send to the user (by email through Brevo later). */
export function accessLinkUrl(origin: string, token: string, purpose: "invite" | "reset"): string {
  return `${origin}/${purpose === "invite" ? "invitation" : "reinitialiser"}/${token}`;
}
