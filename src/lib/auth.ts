// Email + password authentication, sessions and one-time links (invitation, reset).

import type { Db } from "./db.ts";
import { hashPassword, randomToken, sha256Hex, verifyPassword } from "./crypto.ts";

export type Role = "admin" | "setter" | "client";

/** The logged-in user. clientId comes only from here, never from the URL or a form. */
export interface SessionUser {
  id: string;
  email: string;
  name: string;
  role: Role;
  clientId: string | null;
}

export const SESSION_COOKIE = "runia_session";
export const SESSION_TTL_MS = 14 * 24 * 3600 * 1000;
export const INVITE_TTL_MS = 7 * 24 * 3600 * 1000;
export const RESET_TTL_MS = 2 * 3600 * 1000;
export const MIN_PASSWORD_LENGTH = 10;

// Login attempt limit: after too many wrong passwords in the window, login is refused (even with
// the right password) until the window has passed. Per email address and per IP address.
export const LOGIN_WINDOW_MS = 15 * 60 * 1000;
export const MAX_FAILURES_PER_EMAIL = 5;
export const MAX_FAILURES_PER_IP = 20;

export class TooManyAttempts extends Error {}

/** Home page of each role. */
export const HOME: Record<Role, string> = { admin: "/admin", setter: "/commercial", client: "/client" };

interface UserRow {
  id: string;
  email: string;
  name: string;
  role: Role;
  client_id: string | null;
  password_hash: string | null;
}

const toSessionUser = (r: UserRow): SessionUser => ({ id: r.id, email: r.email, name: r.name, role: r.role, clientId: r.client_id });

// Used to spend the same time on unknown emails as on wrong passwords.
const DUMMY_HASH = "pbkdf2$100000$AAAAAAAAAAAAAAAAAAAAAA==$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=";

export function validatePassword(password: string): string | null {
  if (password.length < MIN_PASSWORD_LENGTH) return `Le mot de passe doit contenir au moins ${MIN_PASSWORD_LENGTH} caractères.`;
  if (password.length > 200) return "Le mot de passe est trop long.";
  return null;
}

export async function createSession(db: Db, userId: string, now = Date.now()): Promise<string> {
  const token = randomToken();
  await db
    .prepare("INSERT INTO sessions (token_hash, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)")
    .bind(await sha256Hex(token), userId, now + SESSION_TTL_MS, now)
    .run();
  return token;
}

const failureKeys = async (email: string, ip: string) => ({
  email: await sha256Hex(`email:${email.trim().toLowerCase()}`),
  ip: ip ? await sha256Hex(`ip:${ip}`) : null,
});

/**
 * Checks email + password. Returns a new session token, or null (same answer for every failure).
 * Throws TooManyAttempts when the email or the IP address had too many recent failures.
 */
export async function login(
  db: Db,
  email: string,
  password: string,
  opts: { ip?: string; now?: number } = {},
): Promise<{ token: string; user: SessionUser } | null> {
  const now = opts.now ?? Date.now();
  const keys = await failureKeys(email, opts.ip ?? "");
  const counts = await db
    .prepare("SELECT count(CASE WHEN key = ?1 THEN 1 END) AS by_email, count(CASE WHEN key = ?2 THEN 1 END) AS by_ip FROM login_failures WHERE key IN (?1, ?2) AND at > ?3")
    .bind(keys.email, keys.ip ?? keys.email, now - LOGIN_WINDOW_MS)
    .first<{ by_email: number; by_ip: number }>();
  if ((counts?.by_email ?? 0) >= MAX_FAILURES_PER_EMAIL || (keys.ip && (counts?.by_ip ?? 0) >= MAX_FAILURES_PER_IP)) {
    throw new TooManyAttempts("Trop de tentatives. Réessaie dans 15 minutes ou demande un nouveau lien à Runia.");
  }

  const row = await db
    .prepare("SELECT id, email, name, role, client_id, password_hash FROM users WHERE email = ? AND active = 1")
    .bind(email.trim())
    .first<UserRow>();
  const ok = await verifyPassword(password, row?.password_hash ?? DUMMY_HASH);
  if (!row || !row.password_hash || !ok) {
    await db.batch([
      db.prepare("INSERT INTO login_failures (key, at) VALUES (?, ?)").bind(keys.email, now),
      ...(keys.ip ? [db.prepare("INSERT INTO login_failures (key, at) VALUES (?, ?)").bind(keys.ip, now)] : []),
    ]);
    return null;
  }
  const token = await createSession(db, row.id, now);
  await db.batch([
    db.prepare("UPDATE users SET last_login_at = ? WHERE id = ?").bind(new Date(now).toISOString(), row.id),
    db.prepare("DELETE FROM login_failures WHERE key = ?").bind(keys.email),
  ]);
  return { token, user: toSessionUser(row) };
}

export async function getSessionUser(db: Db, token: string, now = Date.now()): Promise<SessionUser | null> {
  if (!token) return null;
  const row = await db
    .prepare(
      `SELECT u.id, u.email, u.name, u.role, u.client_id, u.password_hash
         FROM sessions s JOIN users u ON u.id = s.user_id
        WHERE s.token_hash = ? AND s.expires_at > ? AND u.active = 1`,
    )
    .bind(await sha256Hex(token), now)
    .first<UserRow>();
  return row ? toSessionUser(row) : null;
}

export async function logout(db: Db, token: string): Promise<void> {
  if (token) await db.prepare("DELETE FROM sessions WHERE token_hash = ?").bind(await sha256Hex(token)).run();
}

export type TokenPurpose = "invite" | "reset";

/** Creates a one-time link token. Any older token with the same purpose for this user stops working. */
export async function createAuthToken(db: Db, userId: string, purpose: TokenPurpose, now = Date.now()): Promise<string> {
  const token = randomToken();
  const ttl = purpose === "invite" ? INVITE_TTL_MS : RESET_TTL_MS;
  await db.batch([
    db.prepare("DELETE FROM auth_tokens WHERE user_id = ? AND purpose = ?").bind(userId, purpose),
    db
      .prepare("INSERT INTO auth_tokens (token_hash, user_id, purpose, expires_at, created_at) VALUES (?, ?, ?, ?, ?)")
      .bind(await sha256Hex(token), userId, purpose, now + ttl, now),
  ]);
  return token;
}

/** Who a valid link belongs to, without using it up (to greet the user by name). */
export async function peekAuthToken(db: Db, token: string, purpose: TokenPurpose, now = Date.now()): Promise<SessionUser | null> {
  const row = await db
    .prepare(
      `SELECT u.id, u.email, u.name, u.role, u.client_id, u.password_hash
         FROM auth_tokens t JOIN users u ON u.id = t.user_id
        WHERE t.token_hash = ? AND t.purpose = ? AND t.expires_at > ? AND u.active = 1`,
    )
    .bind(await sha256Hex(token), purpose, now)
    .first<UserRow>();
  return row ? toSessionUser(row) : null;
}

/**
 * Uses a one-time link to set the password. The token row is deleted atomically
 * (DELETE ... RETURNING), so two concurrent requests cannot both use it.
 * All existing sessions of the user are closed. Returns the user, or null if the link is invalid.
 */
export async function setPasswordWithToken(
  db: Db,
  token: string,
  purpose: TokenPurpose,
  password: string,
  now = Date.now(),
): Promise<SessionUser | null> {
  if (validatePassword(password)) return null;
  const hash = await hashPassword(password);
  const used = await db
    .prepare("DELETE FROM auth_tokens WHERE token_hash = ? AND purpose = ? AND expires_at > ? RETURNING user_id")
    .bind(await sha256Hex(token), purpose, now)
    .first<{ user_id: string }>();
  if (!used) return null;
  await db.batch([
    db.prepare("UPDATE users SET password_hash = ? WHERE id = ? AND active = 1").bind(hash, used.user_id),
    db.prepare("DELETE FROM sessions WHERE user_id = ?").bind(used.user_id),
  ]);
  const row = await db
    .prepare("SELECT id, email, name, role, client_id, password_hash FROM users WHERE id = ? AND active = 1")
    .bind(used.user_id)
    .first<UserRow>();
  return row ? toSessionUser(row) : null;
}

/** Removes expired sessions and links (called opportunistically). */
export async function purgeExpired(db: Db, now = Date.now()): Promise<void> {
  await db.batch([
    db.prepare("DELETE FROM sessions WHERE expires_at <= ?").bind(now),
    db.prepare("DELETE FROM auth_tokens WHERE expires_at <= ?").bind(now),
    db.prepare("DELETE FROM login_failures WHERE at <= ?").bind(now - LOGIN_WINDOW_MS),
  ]);
}
