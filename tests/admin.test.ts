import { test } from "node:test";
import assert from "node:assert/strict";
import { createTestDb } from "./d1-shim.ts";
import { AdminError, createAccessLink, createClient, getClient, inviteUser, listMissionSteps, setLemlistKey } from "../src/lib/admin.ts";
import { decryptSecret } from "../src/lib/crypto.ts";
import { setPasswordWithToken } from "../src/lib/auth.ts";

const ENC_KEY = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))));

const fakeLemlist = (status: number, body: unknown = { name: "Perel Web Studio (test)" }): typeof fetch =>
  (async () => new Response(JSON.stringify(body), { status })) as typeof fetch;

test("a new client gets the default mission timeline", async () => {
  const db = createTestDb();
  const id = await createClient(db, { name: "  Client   Test ", missionStartDate: "2026-12-15" });
  const c = await getClient(db, id);
  assert.equal(c?.name, "Client Test");
  assert.equal(c?.mission_start_date, "2026-12-15");
  assert.deepEqual((await listMissionSteps(db, id)).map((s) => s.label), ["Workshop", "Ciblage", "Rédaction", "Lancement", "Appels", "Bilan"]);
  await assert.rejects(() => createClient(db, { name: "" }), AdminError);
  await assert.rejects(() => createClient(db, { name: "X", missionStartDate: "15/12/2026" }), AdminError);
});

test("the Lemlist key is checked, stored encrypted, and only its last 4 characters are readable", async () => {
  const db = createTestDb();
  const id = await createClient(db, { name: "Client Test" });
  const key = "0123456789abcdef0123456789abWXYZ";
  assert.equal(await setLemlistKey(db, ENC_KEY, id, key, fakeLemlist(200)), "Perel Web Studio (test)");
  const row = await db.prepare("SELECT lemlist_key_enc, lemlist_key_last4 FROM clients WHERE id = ?").bind(id).first<{ lemlist_key_enc: string; lemlist_key_last4: string }>();
  assert.equal(row?.lemlist_key_last4, "WXYZ");
  assert.ok(!row?.lemlist_key_enc.includes(key));
  assert.equal(await decryptSecret(ENC_KEY, row!.lemlist_key_enc), key);
  // getClient (used by pages) never returns the encrypted key.
  assert.ok(!("lemlist_key_enc" in (await getClient(db, id))!));
});

test("a key refused by Lemlist is not stored", async () => {
  const db = createTestDb();
  const id = await createClient(db, { name: "Client Test" });
  await assert.rejects(() => setLemlistKey(db, ENC_KEY, id, "0123456789abcdef", fakeLemlist(401)), /refusé/);
  await assert.rejects(() => setLemlistKey(db, ENC_KEY, id, "short", fakeLemlist(200)), /format/);
  assert.equal((await getClient(db, id))?.lemlist_key_last4, null);
});

test("access link: invitation before the first password, reset afterwards", async () => {
  const db = createTestDb();
  const { userId, token } = await inviteUser(db, { email: "new@runia.test", name: "New", role: "admin" });
  assert.equal((await createAccessLink(db, userId)).purpose, "invite");
  // A new invitation replaces the first one.
  assert.equal(await setPasswordWithToken(db, token, "invite", "correct horse battery"), null);
  const again = await createAccessLink(db, userId);
  await setPasswordWithToken(db, again.token, "invite", "correct horse battery");
  assert.equal((await createAccessLink(db, userId)).purpose, "reset");
});
