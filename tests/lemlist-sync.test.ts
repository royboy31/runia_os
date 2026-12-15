// Lemlist sync against a fake Lemlist (fake data only).

import { test } from "node:test";
import assert from "node:assert/strict";
import { createTestDb } from "./d1-shim.ts";
import type { Db } from "../src/lib/db.ts";
import { createClient } from "../src/lib/admin.ts";
import { getSyncState, normalizeActivities, syncLemlistClient } from "../src/lib/lemlist-sync.ts";
import type { LemlistActivity } from "../src/lib/lemlist.ts";

const TYPES = ["emailsSent", "emailsOpened", "emailsClicked", "emailsReplied", "skipped", "emailsInterested"];

/** A fake activity feed, newest first, like the real one. */
function makeFeed(n: number, startMs = Date.UTC(2026, 10, 1)): LemlistActivity[] {
  const feed: LemlistActivity[] = [];
  for (let i = 0; i < n; i++) {
    feed.push({
      _id: `act-${i}`,
      type: TYPES[i % TYPES.length],
      createdAt: new Date(startMs + i * 60_000).toISOString(),
      leadId: `lead-${i % 37}`,
      campaignId: i % 2 ? "camp-1" : "camp-2",
      sequenceStep: i % 3,
      leadFirstName: `Prénom${i % 37}`,
      leadLastName: "Exemple",
      leadEmail: `lead${i % 37}@exemple.test`,
      leadCompanyName: `Société ${i % 37}`,
    });
  }
  return feed.reverse();
}

function fakeLemlist(feed: () => LemlistActivity[], log: string[] = []): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    log.push(`${init?.method ?? "GET"} ${url.pathname}${url.search}`);
    if (url.pathname === "/api/campaigns") {
      return Response.json([
        { _id: "camp-1", name: "Campagne Belgique", status: "running" },
        { _id: "camp-2", name: "Campagne France", status: "paused" },
      ]);
    }
    if (url.pathname.startsWith("/api/v2/campaigns/") && url.pathname.endsWith("/stats")) {
      if (!url.searchParams.get("startDate") || !url.searchParams.get("endDate")) return new Response("{}", { status: 400 });
      const id = url.pathname.split("/")[4];
      if (id === "camp-2") return new Response("{}", { status: 404 });
      return Response.json({ nbLeads: 176, nbLeadsLaunched: 175, nbLeadsReached: 174, nbLeadsOpened: 79, nbLeadsInteracted: 39,
        nbLeadsAnswered: 11, nbLeadsInterested: 11, nbLeadsNotInterested: 33, nbLeadsUnsubscribed: 2, messagesSent: 446, messagesBounced: 3 });
    }
    if (url.pathname === "/api/activities") {
      const offset = Number(url.searchParams.get("offset"));
      const limit = Number(url.searchParams.get("limit"));
      return Response.json(feed().slice(offset, offset + limit));
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
}

const count = async (db: Db, sql: string, ...args: unknown[]) => (await db.prepare(sql).bind(...args).first<{ n: number }>())!.n;

test("normalizeActivities keeps only reporting fields and skips bots and unknown types", () => {
  const { prospects, events } = normalizeActivities([
    { _id: "1", type: "emailsOpened", createdAt: "2026-12-01T10:00:00Z", leadId: "L", bot: true },
    { _id: "2", type: "skipped", createdAt: "2026-12-01T10:00:00Z", leadId: "L" },
    { _id: "3", type: "emailsReplied", createdAt: "2026-12-01T10:00:00Z", leadId: "L", leadFirstName: " Anne ", campaignId: "C" },
  ]);
  assert.deepEqual(events.map((e) => [e.id, e.type]), [["3", "replied"]]);
  assert.equal(prospects[0].firstName, "Anne");
  assert.ok(!("subject" in events[0]));
});

test("first sync reads the whole feed over several runs, then only new activity", async () => {
  const db = createTestDb();
  const clientId = await createClient(db, { name: "Client Test" });
  let feed = makeFeed(450);
  const log: string[] = [];
  const fetchFn = fakeLemlist(() => feed, log);

  // Run 1: budget of 3 requests = campaigns + 2 pages.
  let r = await syncLemlistClient(db, clientId, "k", { fetchFn, maxRequests: 3 });
  assert.equal(r.backfillDone, false);
  assert.equal((await getSyncState(db, clientId))?.backfill_offset, 200);

  // New activity arrives during the backfill.
  feed = [...makeFeed(10, Date.UTC(2026, 11, 5)).map((a) => ({ ...a, _id: `new-${a._id}` })), ...feed];

  r = await syncLemlistClient(db, clientId, "k", { fetchFn, maxRequests: 10 });
  assert.equal(r.backfillDone, true);
  r = await syncLemlistClient(db, clientId, "k", { fetchFn, maxRequests: 10 });
  assert.equal(r.error, undefined);

  const events = await count(db, "SELECT count(*) AS n FROM email_events WHERE client_id = ?", clientId);
  assert.equal(events, feed.filter((a) => a.type !== "skipped").length, "every activity stored once, none skipped");
  assert.equal(await count(db, "SELECT count(*) AS n FROM email_events WHERE prospect_id IS NULL"), 0);
  assert.equal(await count(db, "SELECT count(*) AS n FROM prospects WHERE client_id = ?", clientId), 37);
  assert.equal(await count(db, "SELECT count(*) AS n FROM lemlist_campaigns WHERE client_id = ?", clientId), 2);

  // Steady state: one campaigns call + one page.
  log.length = 0;
  r = await syncLemlistClient(db, clientId, "k", { fetchFn, maxStats: 0 });
  assert.equal(r.requests, 2);
  assert.equal(r.stored, 0);
  assert.ok(log.every((l) => l.startsWith("GET ")), "read only");
});

test("every campaign is read, page by page, whatever its status", async () => {
  const db = createTestDb();
  const clientId = await createClient(db, { name: "Client Test" });
  const statuses = ["running", "paused", "ended", "draft", "archived"];
  const all = Array.from({ length: 130 }, (_, i) => ({ _id: `c${i}`, name: `Campagne ${i}`, status: statuses[i % statuses.length] }));
  const fetchFn = (async (input: string | URL | Request) => {
    const url = new URL(String(input));
    if (url.pathname === "/api/campaigns") {
      const offset = Number(url.searchParams.get("offset"));
      return Response.json(all.slice(offset, offset + Number(url.searchParams.get("limit"))));
    }
    return Response.json([]);
  }) as typeof fetch;
  await syncLemlistClient(db, clientId, "k", { fetchFn });
  assert.equal(await count(db, "SELECT count(*) AS n FROM lemlist_campaigns WHERE client_id = ?", clientId), 130);
  assert.equal(await count(db, "SELECT count(DISTINCT status) AS n FROM lemlist_campaigns WHERE client_id = ?", clientId), 5);
});

test("Lemlist's own campaign numbers are read, and a campaign Lemlist refuses does not block the others", async () => {
  const db = createTestDb();
  const clientId = await createClient(db, { name: "Client Test" });
  const log: string[] = [];
  const r = await syncLemlistClient(db, clientId, "k", { fetchFn: fakeLemlist(() => [], log) });
  assert.equal(r.error, undefined);
  assert.equal(r.statsRequests, 2);
  const rows = (
    await db.prepare("SELECT id, leads_total, leads_opened, messages_sent, stats_at FROM lemlist_campaigns WHERE client_id = ? ORDER BY id").bind(clientId).all<{
      id: string; leads_total: number | null; leads_opened: number | null; messages_sent: number | null; stats_at: string | null;
    }>()
  ).results;
  assert.deepEqual(rows.map((x) => [x.id, x.leads_total, x.leads_opened, x.messages_sent]), [["camp-1", 176, 79, 446], ["camp-2", null, null, null]]);
  assert.ok(rows.every((x) => x.stats_at), "both moved to the back of the queue");
  assert.ok(log.every((l) => l.startsWith("GET ")), "read only");
  // Next run reads the least recently read first, within its budget.
  const r2 = await syncLemlistClient(db, clientId, "k", { fetchFn: fakeLemlist(() => []), maxStats: 1 });
  assert.equal(r2.statsRequests, 1);
});

test("a key refused by Lemlist is recorded, not thrown", async () => {
  const db = createTestDb();
  const clientId = await createClient(db, { name: "Client Test" });
  const refused = (async () => new Response("{}", { status: 401 })) as unknown as typeof fetch;
  const r = await syncLemlistClient(db, clientId, "k", { fetchFn: refused });
  assert.match(r.error!, /refusé/);
  assert.match((await getSyncState(db, clientId))!.last_error!, /refusé/);
});

test("the same Lemlist workspace synced for two clients stays separate", async () => {
  const db = createTestDb();
  const a = await createClient(db, { name: "A" });
  const b = await createClient(db, { name: "B" });
  const fetchFn = fakeLemlist(() => makeFeed(50));
  await syncLemlistClient(db, a, "k", { fetchFn });
  await syncLemlistClient(db, b, "k", { fetchFn });
  const crossed = await count(
    db,
    "SELECT count(*) AS n FROM email_events e JOIN prospects p ON p.id = e.prospect_id WHERE p.client_id <> e.client_id",
  );
  assert.equal(crossed, 0);
  assert.equal(await count(db, "SELECT count(*) AS n FROM email_events WHERE client_id = ?", a), await count(db, "SELECT count(*) AS n FROM email_events WHERE client_id = ?", b));
});
