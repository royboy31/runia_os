import { test } from "node:test";
import assert from "node:assert/strict";
import { createTestDb } from "./d1-shim.ts";
import { decryptSecret } from "../src/lib/crypto.ts";
import { AlloError, checkAlloKey, exploreAllo, getAlloAccount, getAlloKey, setAlloKey } from "../src/lib/allo.ts";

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
    if (p === "/conversations") {
      const page = Number(u.searchParams.get("page"));
      return Response.json({
        data: [{ contact_number: "+32499999999", last_activity_at: page === 1 ? "2026-12-03T10:00:00Z" : "2025-06-01T09:00:00Z" }],
        pagination: { page, size: 1, total_count: 42, total_pages: 42, has_more: page < 42 },
      });
    }
    if (p === "/conversations/items/search") return Response.json({ data: [{ id: "cll-1", type: "CALL", duration: 30, summary: "texte privé" }], pagination: { total_count: 300 } });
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

test("Allo explorer counts conversations per line and shows only the structure of a call", async () => {
  const f = fakeAllo();
  const o = await exploreAllo("ak_live_test_key_1234", "Api-Key", f.fn);
  assert.equal(o.team, "Équipe Test");
  assert.equal(o.users.length, 1);
  assert.equal(o.numbers.length, 1); // the sender id without a number is left out
  assert.deepEqual(o.numbers[0], { number: "+32400000001", name: "Ligne test", type: "NUMBER", users: "Setter Test", conversations: 42, newest: "2026-12-03T10:00:00Z", oldest: "2025-06-01T09:00:00Z" });
  assert.equal(o.items.total, 300);
  assert.ok(o.items.shape.includes("summary: string"));
  assert.ok(!JSON.stringify(o).includes("texte privé") && !JSON.stringify(o).includes("+32499999999"));
  assert.deepEqual(o.errors, []);
  // Read only: GETs, and the one documented search POST.
  assert.ok(f.seen.every((s) => s.method === "GET" || s.url.endsWith("/conversations/items/search")));
});
