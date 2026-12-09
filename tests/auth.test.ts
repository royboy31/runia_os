import { test } from "node:test";
import assert from "node:assert/strict";
import { createTestDb } from "./d1-shim.ts";
import {
  createAuthToken,
  getSessionUser,
  login,
  logout,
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
