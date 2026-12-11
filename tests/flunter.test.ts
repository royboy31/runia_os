import { test } from "node:test";
import assert from "node:assert/strict";
import { createTestDb } from "./d1-shim.ts";
import { inviteUser } from "../src/lib/admin.ts";
import { decryptSecret } from "../src/lib/crypto.ts";
import { checkFlunterKey, exploreFlunter, FlunterError, getFlunterAccount, getFlunterKey, importFlunterKey, setFlunterKey, setSetterFlunterId, shapeOf } from "../src/lib/flunter.ts";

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

test("a key handed over as a secret is imported once, and never over a stored key", async () => {
  const db = createTestDb();
  assert.equal(await importFlunterKey(db, ENC, undefined, fakeFlunter().fn), null);
  assert.equal(await getFlunterKey(db, ENC), null);
  assert.equal(await importFlunterKey(db, ENC, "flunter-import-key-5678", fakeFlunter().fn), "Runia Test");
  assert.equal(await getFlunterKey(db, ENC), "flunter-import-key-5678");
  await setFlunterKey(db, ENC, "flunter-admin-key-1111", fakeFlunter().fn);
  const f = fakeFlunter();
  assert.equal(await importFlunterKey(db, ENC, "flunter-import-key-5678", f.fn), null);
  assert.equal(f.seen.length, 0);
  assert.equal(await getFlunterKey(db, ENC), "flunter-admin-key-1111");
});

test("shape lists field names and types, never values", () => {
  const lines = shapeOf({ uuid: "secret-uuid", to: "+32470000000", contact: { name: "Jean Test" }, tags: [{ id: 3 }], outcome: null });
  assert.deepEqual(lines, ["uuid: string", "to: string", "contact: object", "contact.name: string", "tags: array(1)", "tags[]: object", "tags[].id: number", "outcome: null"]);
  assert.ok(!lines.join(" ").includes("Jean") && !lines.join(" ").includes("+32"));
});

test("exploration is GET only, survives failing endpoints, and returns no call values", async () => {
  const seen: { url: string; method: string }[] = [];
  const page = (results: unknown[], totalItems: number) => Response.json({ results, totalItems, limitPerPage: 1, totalPages: totalItems, currentPage: 1 });
  const fn = (async (url: string, init: RequestInit) => {
    seen.push({ url, method: init.method ?? "GET" });
    const path = new URL(url).pathname;
    if (path === "/v1/users") return Response.json({ data: [{ uuid: "u1", firstName: "Sam", lastName: "Setter", email: "sam@x.test", isManager: true }] });
    if (path === "/v1/workspaces") return page([{ uuid: "w1", name: "Runia" }], 1);
    if (path === "/v1/organization/preferences") return Response.json({ data: { enableTranscriptions: true, outcomes: { "1": { label: "RDV pris", value: 1, enabled: true, editable: true, custom: true }, "5": { label: "outcome.not_interested", value: 5, enabled: true, editable: false, custom: false }, "9": { label: "x", value: 9, enabled: false } } } });
    if (path === "/v1/campaigns") return page([{ uuid: "c1", name: "Client A - Décembre" }], 1);
    if (path === "/v1/calls") return page([{ uuid: "call1", to: "+32470000000", callStatus: 7, contact: { name: "Jean Test" } }], 42);
    if (path === "/v1/tasks") return page([], 3);
    if (path === "/v1/statistics/global") return new Response("{}", { status: 500 });
    if (path === "/v1/contacts") return page([], 900);
    return new Response("{}", { status: 404 });
  }) as unknown as typeof fetch;
  const o = await exploreFlunter("flunter-test-key-1234", fn, new Date("2026-12-11T10:00:00Z"));
  assert.ok(seen.every((s) => s.method === "GET"));
  assert.ok(seen.some((s) => s.url.includes("search[dateRange][from]=2026-11-12&search[dateRange][to]=2026-12-11")));
  assert.deepEqual(o.users, [{ uuid: "u1", name: "Sam Setter", email: "sam@x.test", role: "manager" }]);
  assert.deepEqual(o.outcomes, [
    { id: "1", label: "RDV pris (perso)", group: "succès" },
    { id: "5", label: "outcome.not_interested", group: "refus" },
  ]);
  assert.equal(o.calls30d.total, 42);
  assert.equal(o.contactsTotal, 900);
  assert.deepEqual(o.campaigns.names, ["Client A - Décembre"]);
  assert.equal(o.stats30d, null);
  assert.equal(o.errors.length, 1);
  const out = JSON.stringify({ ...o, users: [] });
  assert.ok(!out.includes("Jean") && !out.includes("+32470"), "no prospect values");
  assert.ok(o.callShape.includes("contact.name: string"));
});
