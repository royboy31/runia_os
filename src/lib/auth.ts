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
export const SESSION_TTL_MS = 30 * 24 * 3600 * 1000; // stay logged in 30 days on a device (Roy, 16/12)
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
    .bind(email.trim().toLowerCase())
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
    // The link logs the user in: it counts as their last login.
    db.prepare("UPDATE users SET password_hash = ?, last_login_at = ? WHERE id = ? AND active = 1").bind(hash, new Date(now).toISOString(), used.user_id),
    db.prepare("DELETE FROM sessions WHERE user_id = ?").bind(used.user_id),
  ]);
  const row = await db
    .prepare("SELECT id, email, name, role, client_id, password_hash FROM users WHERE id = ? AND active = 1")
    .bind(used.user_id)
    .first<UserRow>();
  // A new password ends the "too many attempts" block on this email: the old failures were for the old password.
  if (row) await db.prepare("DELETE FROM login_failures WHERE key = ?").bind((await failureKeys(row.email, "")).email).run();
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

/**
 * Changes the password of a logged-in user after checking the current one. Closes every session
 * of the user (other devices included) and returns a new session token for this device.
 * Returns an error message, or the new token.
 */
export async function changePassword(
  db: Db,
  userId: string,
  current: string,
  next: string,
  now = Date.now(),
): Promise<{ error: string } | { token: string }> {
  // Wrong current passwords are limited like logins, so a borrowed session cannot guess it.
  const key = await sha256Hex(`change:${userId}`);
  const tries = await db.prepare("SELECT count(*) AS n FROM login_failures WHERE key = ? AND at > ?").bind(key, now - LOGIN_WINDOW_MS).first<{ n: number }>();
  if ((tries?.n ?? 0) >= MAX_FAILURES_PER_EMAIL) return { error: "Trop d'essais. Réessaie dans 15 minutes." };
  const row = await db.prepare("SELECT password_hash FROM users WHERE id = ? AND active = 1").bind(userId).first<{ password_hash: string | null }>();
  if (!row?.password_hash || !(await verifyPassword(current, row.password_hash))) {
    await db.prepare("INSERT INTO login_failures (key, at) VALUES (?, ?)").bind(key, now).run();
    return { error: "Le mot de passe actuel est incorrect." };
  }
  const invalid = validatePassword(next);
  if (invalid) return { error: invalid };
  if (next === current) return { error: "Choisis un mot de passe différent de l'actuel." };
  await db.batch([
    db.prepare("UPDATE users SET password_hash = ? WHERE id = ?").bind(await hashPassword(next), userId),
    db.prepare("DELETE FROM sessions WHERE user_id = ?").bind(userId),
    db.prepare("DELETE FROM auth_tokens WHERE user_id = ? AND purpose = 'reset'").bind(userId),
    db.prepare("DELETE FROM login_failures WHERE key = ?").bind(key),
  ]);
  return { token: await createSession(db, userId, now) };
}

// "Mot de passe oublié" requests: limited per email and per IP like failed logins.
export const MAX_RESET_REQUESTS_PER_EMAIL = 3;
export const MAX_RESET_REQUESTS_PER_IP = 10;

/**
 * Self-service password reset. Returns who to email and the link token, or null when nothing is
 * to be sent (unknown or inactive email, or a user who never set a password: their invitation link
 * must keep working, so only an admin can replace it). The page shows the same message either way.
 * Throws TooManyAttempts when the email or the IP asked too often.
 */
export async function requestPasswordReset(
  db: Db,
  email: string,
  opts: { ip?: string; now?: number } = {},
): Promise<{ user: SessionUser; token: string; purpose: "reset" } | null> {
  const now = opts.now ?? Date.now();
  const k = {
    email: await sha256Hex(`reset-email:${email.trim().toLowerCase()}`),
    ip: opts.ip ? await sha256Hex(`reset-ip:${opts.ip}`) : null,
  };
  const counts = await db
    .prepare("SELECT count(CASE WHEN key = ?1 THEN 1 END) AS e, count(CASE WHEN key = ?2 THEN 1 END) AS i FROM login_failures WHERE key IN (?1, ?2) AND at > ?3")
    .bind(k.email, k.ip ?? "", now - LOGIN_WINDOW_MS)
    .first<{ e: number; i: number }>();
  if ((counts?.e ?? 0) >= MAX_RESET_REQUESTS_PER_EMAIL || (counts?.i ?? 0) >= MAX_RESET_REQUESTS_PER_IP) {
    throw new TooManyAttempts("Trop de demandes. Réessaie dans 15 minutes.");
  }
  await db.batch([
    db.prepare("INSERT INTO login_failures (key, at) VALUES (?, ?)").bind(k.email, now),
    ...(k.ip ? [db.prepare("INSERT INTO login_failures (key, at) VALUES (?, ?)").bind(k.ip, now)] : []),
  ]);
  const row = await db
    .prepare("SELECT id, email, name, role, client_id, password_hash FROM users WHERE email = ? AND active = 1")
    .bind(email.trim().toLowerCase())
    .first<UserRow>();
  if (!row?.password_hash) return null;
  return { user: toSessionUser(row), token: await createAuthToken(db, row.id, "reset", now), purpose: "reset" };
}
