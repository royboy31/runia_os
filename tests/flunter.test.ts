import { test } from "node:test";
import assert from "node:assert/strict";
import { createTestDb } from "./d1-shim.ts";
import { inviteUser } from "../src/lib/admin.ts";
import { decryptSecret } from "../src/lib/crypto.ts";
import { checkFlunterKey, FlunterError, getFlunterAccount, setFlunterKey, setSetterFlunterId } from "../src/lib/flunter.ts";

const ENC = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))));
function fakeFlunter(ok = true) {
  const seen: { url: string; method: string; key: string }[] = [];
  const fn = (async (url: string, init: RequestInit) => {
    seen.push({ url, method: init.method ?? "GET", key: (init.headers as Record<string, string>)["x-api-key"] });
    if (!ok) return new Response("{}", { status: 401 });
    if (url.endsWith("/me")) return Response.json({ data: { firstName: "Test", lastName: "User" } });
    if (url.endsWith("/organization")) return Response.json({ data: { name: "Runia Test" } });
    return new Response("{}", { status: 404 });
  }) as unknown as typeof fetch;
  return { fn, seen };
}

test("key check uses GET only and returns the organization", async () => {
  const f = fakeFlunter();
  assert.equal(await checkFlunterKey("flunter-test-key-1234", f.fn), "Runia Test");
  assert.ok(f.seen.every((s) => s.method === "GET" && s.url.startsWith("https://api.flunter.com/v1/")));
  await assert.rejects(() => checkFlunterKey("bad-key-0000", fakeFlunter(false).fn), FlunterError);
});

test("key is stored encrypted, only the last 4 are readable, and can be replaced", async () => {
  const db = createTestDb();
  assert.equal(await getFlunterAccount(db), null);
  await setFlunterKey(db, ENC, "flunter-test-key-1234", fakeFlunter().fn);
  const row = (await db.prepare("SELECT key_enc FROM flunter_account").first<{ key_enc: string }>())!;
  assert.ok(!row.key_enc.includes("flunter-test-key"));
  assert.equal(await decryptSecret(ENC, row.key_enc), "flunter-test-key-1234");
  assert.equal((await getFlunterAccount(db))?.key_last4, "1234");
  await setFlunterKey(db, ENC, "flunter-other-key-9999", fakeFlunter().fn);
  assert.equal((await db.prepare("SELECT count(*) AS n FROM flunter_account").first<{ n: number }>())!.n, 1);
  assert.equal((await getFlunterAccount(db))?.key_last4, "9999");
  await assert.rejects(() => setFlunterKey(db, ENC, "has space", fakeFlunter().fn), FlunterError);
});

test("setter ↔ Flunter user: unique, can be unlinked, only for setters", async () => {
  const db = createTestDb();
  const a = (await inviteUser(db, { email: "a@x.test", name: "A", role: "setter" })).userId;
  const b = (await inviteUser(db, { email: "b@x.test", name: "B", role: "setter" })).userId;
  const adm = (await inviteUser(db, { email: "c@x.test", name: "C", role: "admin" })).userId;
  await setSetterFlunterId(db, a, "fl_1");
  await assert.rejects(() => setSetterFlunterId(db, b, "fl_1"), /déjà relié/);
  await setSetterFlunterId(db, a, "fl_1"); // same again is fine
  await setSetterFlunterId(db, a, "");
  await setSetterFlunterId(db, b, "fl_1");
  await assert.rejects(() => setSetterFlunterId(db, adm, "fl_2"), /introuvable/);
});
