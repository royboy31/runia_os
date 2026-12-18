import { test } from "node:test";
import assert from "node:assert/strict";
import { createTestDb } from "./d1-shim.ts";
import { decryptSecret } from "../src/lib/crypto.ts";
import { AlloError, checkAlloKey, exploreAllo, getAlloAccount, getAlloKey, phoneKey, setAlloKey } from "../src/lib/allo.ts";

const ENC = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))));

/** Fake Allo: accepts "Api-Key <good>" (or the bare key when legacy), with fictitious data only. */
function fakeAllo(opts: { legacy?: boolean; good?: string } = {}) {
  const good = opts.good ?? "ak_live_test_key_1234";
  const seen: { url: string; method: string; auth: string; body?: string }[] = [];
  const fn = (async (url: string, init: RequestInit) => {
    const auth = (init.headers as Record<string, string>).authorization;
    seen.push({ url, method: init.method ?? "GET", auth, body: init.body as string | undefined });
    if (auth !== (opts.legacy ? good : `Api-Key ${good}`)) return new Response("{}", { status: 401 });
    const u = new URL(url);
    const p = u.pathname.replace("/v2/api", "");
    if (p === "/me") return Response.json({ data: { api_key_id: "key-1", scopes: ["CONVERSATIONS_READ", "USERS_READ"], team: { id: "t1", name: "Équipe Test" } } });
    if (p === "/users") return Response.json({ data: [{ id: "usr-1", name: "Setter Test", email: "setter@exemple.test", role: "MEMBER", status: "ACTIVE" }] });
    if (p === "/numbers") return Response.json({ data: [{ number: "+32400000001", name: "Ligne test", type: "NUMBER", users: [{ id: "usr-1", name: "Setter Test" }] }, { number: null, name: "Sender", type: "SENDER_ID" }] });
    if (p === "/tags") return Response.json({ data: [{ key: "client_a", name: "Client A" }] });
    if (p === "/crm/people/search") return Response.json({ data: [], pagination: { total_count: JSON.parse(init.body as string).filters ? 7 : 10 } });
    if (p === "/conversations/items/search") {
      const b = JSON.parse(init.body as string);
      if (b.size === 100)
        return Response.json({
          data: [
            { id: "cll-1", type: "CALL", contact_number: "+32 470 11 22 33", result: "ANSWERED", tags: ["Client A"], contacts: [{ id: "per-1" }], summary: "texte privé" },
            { id: "cll-2", type: "CALL", contact_number: "+32499999999", result: "VOICEMAIL", tags: [], contacts: [] },
          ],
          pagination: { total_count: 2 },
        });
      if (b.sort) return Response.json({ data: [{ date: b.sort === "DATE_ASC" ? "2026-10-05T09:00:00Z" : "2026-12-18T09:00:00Z" }], pagination: { total_count: 300 } });
      const total = b.type === "SMS" ? 50 : b.user_id ? 100 : b.allo_number ? 120 : b.date ? 30 : b.result ? 80 : b.direction ? 250 : 300;
      return Response.json({ data: [], pagination: { total_count: total } });
    }
    return new Response("{}", { status: 404 });
  }) as unknown as typeof fetch;
  return { fn, seen };
}

test("Allo key check reads /me with the documented scheme, and falls back to the bare key", async () => {
  const f = fakeAllo();
  assert.deepEqual(await checkAlloKey("ak_live_test_key_1234", f.fn), { scheme: "Api-Key", team: "Équipe Test", scopes: ["CONVERSATIONS_READ", "USERS_READ"] });
  assert.ok(f.seen.every((s) => s.method === "GET" && s.url.startsWith("https://api.withallo.com/v2/api/")));
  const legacy = fakeAllo({ legacy: true, good: "00000000-test-key-0000" });
  assert.equal((await checkAlloKey("00000000-test-key-0000", legacy.fn)).scheme, "raw");
  await assert.rejects(() => checkAlloKey("wrong-key-0000", fakeAllo().fn), AlloError);
});

test("Allo key is stored encrypted, only the last 4 are readable, and can be replaced", async () => {
  const db = createTestDb();
  assert.equal(await getAlloAccount(db), null);
  await setAlloKey(db, ENC, "ak_live_test_key_1234", fakeAllo().fn);
  const row = (await db.prepare("SELECT key_enc FROM allo_account").first<{ key_enc: string }>())!;
  assert.ok(!row.key_enc.includes("ak_live"));
  assert.equal(await decryptSecret(ENC, row.key_enc), "ak_live_test_key_1234");
  assert.equal((await getAlloAccount(db))?.key_last4, "1234");
  assert.deepEqual(await getAlloKey(db, ENC), { key: "ak_live_test_key_1234", scheme: "Api-Key" });
  await setAlloKey(db, ENC, "00000000-test-key-9999", fakeAllo({ legacy: true, good: "00000000-test-key-9999" }).fn);
  assert.equal((await db.prepare("SELECT count(*) AS n FROM allo_account").first<{ n: number }>())!.n, 1);
  assert.equal((await getAlloKey(db, ENC))?.scheme, "raw");
  await assert.rejects(() => setAlloKey(db, ENC, "has space", fakeAllo().fn), AlloError);
});

test("Allo explorer counts calls and matches a sample by phone, without showing prospect data", async () => {
  const f = fakeAllo();
  const phones = new Map([[phoneKey("0470/11.22.33"), new Set(["client-a"])]]);
  const o = await exploreAllo("ak_live_test_key_1234", "Api-Key", f.fn, phones);
  assert.equal(o.team, "Équipe Test");
  assert.deepEqual(o.totals, { calls: 300, sms: 50, outbound: 250, answered: 80, voicemail: 80 });
  assert.equal(o.firstCall, "2026-10-05T09:00:00Z");
  assert.deepEqual(o.months, [{ month: "2026-10", calls: 30 }, { month: "2026-11", calls: 30 }, { month: "2026-12", calls: 30 }]);
  assert.equal(o.users[0].calls, 100);
  assert.deepEqual(o.numbers, [{ number: "+32400000001", name: "Ligne test", users: "Setter Test", calls: 120 }]); // sender id left out
  assert.deepEqual(o.tags, ["Client A"]);
  assert.deepEqual(o.people, { total: 10, withEmail: 7 });
  assert.equal(o.sample.size, 2);
  assert.equal(o.sample.matchOne, 1);
  assert.equal(o.sample.matchNone, 1);
  assert.deepEqual(o.sample.tagCounts, [["Client A", 1]]);
  assert.ok(o.callShape.includes("summary: string"));
  const shown = JSON.stringify(o);
  assert.ok(!shown.includes("texte privé") && !shown.includes("470 11") && !shown.includes("+32499999999"));
  assert.deepEqual(o.errors, []);
  // Read only: GETs, and the documented search POSTs.
  assert.ok(f.seen.every((s) => s.method === "GET" || s.url.endsWith("/search")));
});
