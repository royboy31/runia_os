import { test } from "node:test";
import assert from "node:assert/strict";
import { createTestDb } from "./d1-shim.ts";
import {
  createAuthToken,
  getSessionUser,
  login,
  LOGIN_WINDOW_MS,
  logout,
  MAX_FAILURES_PER_EMAIL,
  MAX_FAILURES_PER_IP,
  purgeExpired,
  TooManyAttempts,
  peekAuthToken,
  RESET_TTL_MS,
  SESSION_TTL_MS,
  setPasswordWithToken,
  validatePassword,
} from "../src/lib/auth.ts";
import { createClient, inviteUser, setUserActive } from "../src/lib/admin.ts";
import { decryptSecret, encryptSecret, hashPassword, verifyPassword } from "../src/lib/crypto.ts";

const PW = "correct horse battery";

test("password hashing round-trips and rejects wrong passwords", async () => {
  const h = await hashPassword(PW);
  assert.ok(h.startsWith("pbkdf2$100000$"));
  assert.equal(await verifyPassword(PW, h), true);
  assert.equal(await verifyPassword("wrong password!", h), false);
  assert.equal(await verifyPassword(PW, "garbage"), false);
});

test("secrets are encrypted with AES-GCM and only decrypt with the right key", async () => {
  const key = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))));
  const other = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))));
  const stored = await encryptSecret(key, "lemlist-secret-1234");
  assert.ok(!stored.includes("lemlist-secret"));
  assert.equal(await decryptSecret(key, stored), "lemlist-secret-1234");
  await assert.rejects(() => decryptSecret(other, stored));
});

test("password rules", () => {
  assert.ok(validatePassword("short"));
  assert.equal(validatePassword(PW), null);
});

test("invite -> set password -> login -> session -> logout", async () => {
  const db = createTestDb();
  const { token } = await inviteUser(db, { email: "Admin@Runia.test", name: "Admin", role: "admin" });

  // No password yet: login impossible.
  assert.equal(await login(db, "admin@runia.test", PW), null);

  assert.equal((await peekAuthToken(db, token, "invite"))?.email, "admin@runia.test");
  assert.equal(await setPasswordWithToken(db, token, "invite", "short"), null, "weak password refused");
  const user = await setPasswordWithToken(db, token, "invite", PW);
  assert.equal(user?.role, "admin");

  // The invitation link is single use.
  assert.equal(await setPasswordWithToken(db, token, "invite", PW), null);
  assert.equal(await peekAuthToken(db, token, "invite"), null);

  assert.equal(await login(db, "admin@runia.test", "wrong password!"), null);
  const ok = await login(db, "  ADMIN@runia.test ", PW);
  assert.ok(ok);
  assert.equal((await getSessionUser(db, ok.token))?.email, "admin@runia.test");

  await logout(db, ok.token);
  assert.equal(await getSessionUser(db, ok.token), null);
});

test("sessions and reset links expire", async () => {
  const db = createTestDb();
  const { token } = await inviteUser(db, { email: "a@runia.test", name: "A", role: "admin" });
  await setPasswordWithToken(db, token, "invite", PW);
  const s = await login(db, "a@runia.test", PW);
  assert.ok(s);
  assert.equal(SESSION_TTL_MS, 30 * 24 * 3600 * 1000, "stay logged in 30 days");
  assert.ok(await getSessionUser(db, s.token, Date.now() + 29 * 24 * 3600 * 1000));
  assert.equal(await getSessionUser(db, s.token, Date.now() + SESSION_TTL_MS + 1), null);

  const userId = (await getSessionUser(db, s.token))!.id;
  const reset = await createAuthToken(db, userId, "reset");
  assert.equal(await setPasswordWithToken(db, reset, "reset", "another password", Date.now() + RESET_TTL_MS + 1), null);
});

test("a password reset closes existing sessions and invalidates older links", async () => {
  const db = createTestDb();
  const { token } = await inviteUser(db, { email: "b@runia.test", name: "B", role: "setter" });
  const user = await setPasswordWithToken(db, token, "invite", PW);
  const s = await login(db, "b@runia.test", PW);
  const first = await createAuthToken(db, user!.id, "reset");
  const second = await createAuthToken(db, user!.id, "reset");
  assert.equal(await peekAuthToken(db, first, "reset"), null, "older reset link no longer works");
  assert.ok(await setPasswordWithToken(db, second, "reset", "brand new password"));
  assert.equal(await getSessionUser(db, s!.token), null, "old session closed");
  assert.equal(await login(db, "b@runia.test", PW), null, "old password refused");
  assert.ok(await login(db, "b@runia.test", "brand new password"));
});

test("an invite link cannot be used as a reset link and vice versa", async () => {
  const db = createTestDb();
  const { token } = await inviteUser(db, { email: "c@runia.test", name: "C", role: "admin" });
  assert.equal(await setPasswordWithToken(db, token, "reset", PW), null);
  assert.ok(await setPasswordWithToken(db, token, "invite", PW));
});

test("deactivated users cannot log in and lose their sessions", async () => {
  const db = createTestDb();
  const admin = await inviteUser(db, { email: "boss@runia.test", name: "Boss", role: "admin" });
  const adminUser = await setPasswordWithToken(db, admin.token, "invite", PW);
  const clientId = await createClient(db, { name: "Client A" });
  const u = await inviteUser(db, { email: "u@client-a.test", name: "U", role: "client", clientId });
  await setPasswordWithToken(db, u.token, "invite", PW);
  const s = await login(db, "u@client-a.test", PW);

  await setUserActive(db, adminUser!.id, u.userId, false);
  assert.equal(await getSessionUser(db, s!.token), null);
  assert.equal(await login(db, "u@client-a.test", PW), null);
  await assert.rejects(() => setUserActive(db, adminUser!.id, adminUser!.id, false), /propre compte/);
});

test("roles: client users need a client, staff users never have one", async () => {
  const db = createTestDb();
  await assert.rejects(() => inviteUser(db, { email: "x@client.test", name: "X", role: "client" }), /rattaché/);
  const clientId = await createClient(db, { name: "Client A" });
  const s = await inviteUser(db, { email: "s@runia.test", name: "S", role: "setter", clientId });
  const row = await db.prepare("SELECT client_id FROM users WHERE id = ?").bind(s.userId).first<{ client_id: string | null }>();
  assert.equal(row?.client_id, null, "setter is never attached to a client");
  await assert.rejects(() => inviteUser(db, { email: "S@runia.test", name: "Dup", role: "admin" }), /existe déjà/);
});

test("login limit: 5 wrong passwords lock the email for 15 minutes, even with the right password", async () => {
  const db = createTestDb();
  const inv = await inviteUser(db, { email: "limit@runia.test", name: "Limit", role: "admin" });
  await setPasswordWithToken(db, inv.token, "invite", PW);
  const t0 = Date.now();
  for (let i = 0; i < MAX_FAILURES_PER_EMAIL; i++) assert.equal(await login(db, "Limit@runia.test", "wrong password!", { ip: `10.0.0.${i}`, now: t0 + i }), null);
  await assert.rejects(() => login(db, "limit@runia.test", PW, { ip: "10.0.0.99", now: t0 + 10 }), TooManyAttempts);
  // After the window, the right password works again and clears the counter.
  assert.ok(await login(db, "limit@runia.test", PW, { now: t0 + LOGIN_WINDOW_MS + 10 }));
  assert.equal(await login(db, "limit@runia.test", "wrong password!", { now: t0 + LOGIN_WINDOW_MS + 20 }), null);
  assert.ok(await login(db, "limit@runia.test", PW, { now: t0 + LOGIN_WINDOW_MS + 30 }));
  // Nothing readable is stored.
  const keys = (await db.prepare("SELECT key FROM login_failures").all<{ key: string }>()).results;
  assert.ok(keys.every((k) => /^[0-9a-f]{64}$/.test(k.key)));
});

test("login limit: a new password through a link lifts the block on that email", async () => {
  const db = createTestDb();
  const inv = await inviteUser(db, { email: "blocked@runia.test", name: "B", role: "admin" });
  const user = await setPasswordWithToken(db, inv.token, "invite", PW);
  const t0 = Date.now();
  for (let i = 0; i < MAX_FAILURES_PER_EMAIL; i++) await login(db, "blocked@runia.test", "wrong password!", { now: t0 + i });
  await assert.rejects(() => login(db, "blocked@runia.test", PW, { now: t0 + 100 }), TooManyAttempts);
  const reset = await createAuthToken(db, user!.id, "reset", t0 + 200);
  assert.ok(await setPasswordWithToken(db, reset, "reset", "brand new password", t0 + 300));
  assert.ok(await login(db, "blocked@runia.test", "brand new password", { now: t0 + 400 }));
});

test("login limit: one IP guessing many accounts is stopped, other IPs are not", async () => {
  const db = createTestDb();
  const inv = await inviteUser(db, { email: "victim@runia.test", name: "Victim", role: "admin" });
  await setPasswordWithToken(db, inv.token, "invite", PW);
  const t0 = Date.now();
  for (let i = 0; i < MAX_FAILURES_PER_IP; i++) await login(db, `guess${i}@runia.test`, "wrong password!", { ip: "203.0.113.9", now: t0 + i });
  await assert.rejects(() => login(db, "victim@runia.test", PW, { ip: "203.0.113.9", now: t0 + 100 }), TooManyAttempts);
  assert.ok(await login(db, "victim@runia.test", PW, { ip: "198.51.100.1", now: t0 + 100 }));
  // Expired failures are purged.
  await purgeExpired(db, t0 + LOGIN_WINDOW_MS + 1000);
  assert.equal((await db.prepare("SELECT count(*) AS n FROM login_failures").first<{ n: number }>())!.n, 0);
});

test("changePassword checks the current password and closes other sessions", async () => {
  const { changePassword } = await import("../src/lib/auth.ts");
  const db = createTestDb();
  const { userId, token } = await inviteUser(db, { email: "cp@x.test", name: "CP", role: "setter" });
  await setPasswordWithToken(db, token, "invite", PW);
  const other = (await login(db, "cp@x.test", PW))!.token;
  assert.deepEqual(await changePassword(db, userId, "wrong password!", "another long password"), { error: "Le mot de passe actuel est incorrect." });
  assert.ok("error" in (await changePassword(db, userId, PW, "short")));
  const res = await changePassword(db, userId, PW, "another long password");
  assert.ok("token" in res);
  assert.equal(await getSessionUser(db, other), null);
  assert.equal((await getSessionUser(db, (res as { token: string }).token))?.id, userId);
  assert.equal(await login(db, "cp@x.test", PW), null);
  assert.ok(await login(db, "CP@X.test", "another long password"), "email is case-insensitive");
});

test("requestPasswordReset: reset for users with a password; nothing for unknown emails or pending invitations", async () => {
  const { requestPasswordReset, MAX_RESET_REQUESTS_PER_EMAIL } = await import("../src/lib/auth.ts");
  const db = createTestDb();
  const { token } = await inviteUser(db, { email: "r@x.test", name: "R", role: "setter" });
  await setPasswordWithToken(db, token, "invite", PW);
  const pending = await inviteUser(db, { email: "new@x.test", name: "N", role: "setter" });
  const r = await requestPasswordReset(db, "R@x.test", { ip: "1.1.1.1" });
  assert.equal(r?.purpose, "reset");
  assert.ok(await peekAuthToken(db, r!.token, "reset"));
  assert.equal(await requestPasswordReset(db, "new@x.test", { ip: "1.1.1.2" }), null);
  assert.ok(await peekAuthToken(db, pending.token, "invite"), "a stranger cannot break a pending invitation");
  assert.equal(await requestPasswordReset(db, "nobody@x.test", { ip: "1.1.1.3" }), null);
  for (let i = 1; i < MAX_RESET_REQUESTS_PER_EMAIL; i++) await requestPasswordReset(db, "r@x.test", { ip: `2.2.2.${i}` });
  await assert.rejects(() => requestPasswordReset(db, "r@x.test", { ip: "3.3.3.3" }), TooManyAttempts);
});

test("changePassword: wrong current passwords are limited", async () => {
  const { changePassword } = await import("../src/lib/auth.ts");
  const db = createTestDb();
  const { userId, token } = await inviteUser(db, { email: "lim@x.test", name: "L", role: "setter" });
  await setPasswordWithToken(db, token, "invite", PW);
  for (let i = 0; i < MAX_FAILURES_PER_EMAIL; i++) await changePassword(db, userId, `wrong guess ${i}!!`, "another long password");
  assert.deepEqual(await changePassword(db, userId, PW, "another long password"), { error: "Trop d'essais. Réessaie dans 15 minutes." });
  const later = Date.now() + LOGIN_WINDOW_MS + 1000;
  assert.ok("token" in (await changePassword(db, userId, PW, "another long password", later)));
});

test("setting a password through a link counts as a login", async () => {
  const db = createTestDb();
  const { token } = await inviteUser(db, { email: "linked@runia.test", name: "L", role: "admin" });
  const before = await db.prepare("SELECT last_login_at FROM users WHERE email = 'linked@runia.test'").first<{ last_login_at: string | null }>();
  assert.equal(before?.last_login_at, null);
  await setPasswordWithToken(db, token, "invite", PW);
  const after = await db.prepare("SELECT last_login_at FROM users WHERE email = 'linked@runia.test'").first<{ last_login_at: string | null }>();
  assert.ok(after?.last_login_at);
});
