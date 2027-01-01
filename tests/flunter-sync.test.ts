// Flunter sync against a fake Flunter (fictitious data only).

import { test } from "node:test";
import assert from "node:assert/strict";
import { createTestDb } from "./d1-shim.ts";
import type { Db } from "../src/lib/db.ts";
import { createClient, inviteUser } from "../src/lib/admin.ts";
import { setFlunterKey, setSetterFlunterId } from "../src/lib/flunter.ts";
import { normalizeCall, REATTRIBUTE, syncFlunter } from "../src/lib/flunter-sync.ts";
import { ADD_PROSPECTS, ATTRIBUTE, linkFlunterCampaign, linkFlunterWorkspace, listFlunterCampaigns, listFlunterWorkspaces, setClientWorkspace } from "../src/lib/flunter-campaigns.ts";
import { attributeCall, confirmMeeting, listToTriage, listUnattributedCalls } from "../src/lib/meetings.ts";
import { listFollowUps } from "../src/lib/meetings.ts";

const ENC = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))));
const NOW = new Date("2026-12-12T10:00:00Z");

type Call = Record<string, unknown>;
const call = (uuid: string, email: string | null, extra: Call = {}): Call => ({
  uuid,
  callStatus: 7,
  callOutcome: 33,
  callDuration: 95,
  createdAt: "2026-12-10T09:00:00+00:00",
  transcriptResume: null,
  recordingUrl: null,
  contact: { uuid: `c-${uuid}`, email, name: `Contact ${uuid}` },
  campaign: { uuid: "camp", name: "Campagne test" },
  user: { uuid: "fl-user-1", email: "setter@runia.test", name: "Setter" },
  ...extra,
});

// Calls and tasks carry a "ws" (workspace uuid) in the fake only; Flunter answers per workspace (workspaceUuid,
// default workspace when omitted).
type Ws = { uuid: string; name: string; isDefault: boolean };
const DEFAULT_WS: Ws = { uuid: "ws-default", name: "Défaut", isDefault: true };
function fakeFlunter(state: { calls: Call[]; tasks: Call[]; fail?: boolean; workspaces?: Ws[] }) {
  const seen: { method: string; url: URL }[] = [];
  const fn = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    seen.push({ method: init?.method ?? "GET", url });
    if (state.fail) return new Response("{}", { status: 500 });
    const page = Number(url.searchParams.get("page") ?? 1);
    const limit = Number(url.searchParams.get("limit") ?? 100);
    const workspaces = state.workspaces ?? [DEFAULT_WS];
    const wsId = url.searchParams.get("workspaceUuid") ?? workspaces.find((w) => w.isDefault)!.uuid;
    const inWs = (x: Call) => (x.ws ?? DEFAULT_WS.uuid) === wsId;
    const paged = (all: Call[]) => {
      const results = all.slice((page - 1) * limit, page * limit);
      return Response.json({ data: { results, totalItems: all.length, limitPerPage: limit, totalPages: Math.max(1, Math.ceil(all.length / limit)), currentPage: page } });
    };
    switch (url.pathname) {
      case "/v1/me":
        return Response.json({ data: { name: "Admin" } });
      case "/v1/organization":
        return Response.json({ data: { name: "Runia Test" } });
      case "/v1/organization/preferences":
        return Response.json({
          data: {
            outcomes: {
              "1": { label: "outcome.meeting", value: 1, enabled: true, custom: false },
              "17": { label: "RDV pris", value: 17, enabled: true, custom: true },
              "26": { label: "Envoyer un mail", value: 26, enabled: true, custom: true },
              "33": { label: "outcome.not_interested", value: 33, enabled: true, custom: false },
              "40": { label: "Messagerie", value: 40, enabled: true, custom: true },
              "4": { label: "enum.call.outcome.SEND_MAIL_INFO", value: 4, enabled: true, custom: false },
              "9": { label: "enum.call.outcome.WENT_TO_VOICEMAIL", value: 9, enabled: true, custom: false },
              "41": { label: "Voicemail", value: 41, enabled: true, custom: true },
              "34": { label: "enum.call.outcome.SOMETHING_NEW", value: 34, enabled: true, custom: false },
            },
          },
        });
      case "/v1/users":
        return Response.json({ data: [{ uuid: "fl-user-1", email: "Setter@Runia.test", name: "Setter" }] });
      case "/v1/workspaces":
        return Response.json({ data: { results: workspaces, totalItems: workspaces.length, limitPerPage: 100, totalPages: 1, currentPage: 1 } });
      case "/v1/calls": {
        const from = url.searchParams.get("search[dateRange][from]")!;
        return paged(state.calls.filter((c) => inWs(c) && String(c.createdAt).slice(0, 10) >= from));
      }
      case "/v1/tasks":
        return paged(state.tasks.filter((t) => inWs(t) && url.searchParams.getAll("search[status][]").includes(String(t.status))));
    }
    return new Response("{}", { status: 404 });
  }) as typeof fetch;
  return { fn, seen };
}

async function setup() {
  const db = createTestDb();
  const a = await createClient(db, { name: "Client A" });
  const b = await createClient(db, { name: "Client B" });
  const addProspect = (client: string, email: string) =>
    db.prepare("INSERT INTO prospects (id, client_id, source, first_name, email) VALUES (?, ?, 'lemlist', 'Test', ?)").bind(crypto.randomUUID(), client, email).run();
  await addProspect(a, "anne@exemple.test");
  await addProspect(b, "bob@exemple.test");
  await addProspect(a, "both@exemple.test");
  await addProspect(b, "both@exemple.test");
  const { userId: setter } = await inviteUser(db, { email: "setter@runia.test", name: "Setter", role: "setter" });
  await setFlunterKey(db, ENC, "flunter-test-key-1234", fakeFlunter({ calls: [], tasks: [] }).fn);
  return { db, a, b, setter, addProspect };
}

const rows = (db: Db, sql: string, ...args: unknown[]) => db.prepare(sql).bind(...args).all<Record<string, unknown>>().then((r) => r.results.map((x) => ({ ...x })));

test("a call is attributed only when its email belongs to exactly one client", async () => {
  const { db, a, b, setter } = await setup();
  const f = fakeFlunter({
    calls: [
      call("k1", "Anne@Exemple.test", { callOutcome: 17, transcriptResume: "Veut un nouveau site." }),
      call("k2", "bob@exemple.test", { callOutcome: 26 }),
      call("k3", "both@exemple.test"),
      call("k4", null),
      call("k5", "inconnu@exemple.test", { callStatus: 4, callOutcome: null, callDuration: 0 }),
      call("k6", "anne@exemple.test", { callStatus: 2 }), // still ringing: not kept
    ],
    tasks: [
      { uuid: "t1", status: 1, scheduledAt: "2027-02-10T09:00:00+00:00", title: "Rappeler en février", processed: false, contact: { email: "anne@exemple.test" } },
      { uuid: "t2", status: 2, scheduledAt: null, title: "Rappeler", processed: false, contact: { email: "both@exemple.test" } },
    ],
  });
  const r = (await syncFlunter(db, ENC, { fetchFn: f.fn, now: NOW }))!;
  assert.ok(f.seen.every((s) => s.method === "GET" && s.url.origin === "https://api.flunter.com"), "read only");
  assert.equal(r.error, undefined);
  assert.equal(r.calls, 5);
  assert.equal(r.attributed, 2);
  assert.equal(r.unattributed, 3);

  const byId = Object.fromEntries((await rows(db, "SELECT * FROM calls WHERE source = 'flunter'")).map((c) => [c.external_id, c]));
  assert.equal(byId.k1.client_id, a);
  assert.equal(byId.k2.client_id, b);
  assert.equal(byId.k3.client_id, null, "email in two clients: never guessed");
  assert.equal(byId.k4.client_id, null);
  assert.equal(byId.k5.client_id, null);
  assert.equal(byId.k1.setter_user_id, setter, "setter linked by the same email");
  assert.equal(byId.k1.outcome, "RDV pris");
  assert.equal(byId.k1.outcome_group, "success");
  assert.equal(byId.k1.summary, "Veut un nouveau site.");
  assert.equal(byId.k3.outcome, "Pas intéressé", "built-in outcome keys get their French name");
  assert.equal(byId.k1.answered, 1);
  assert.equal(byId.k5.answered, 0);

  // Callbacks: only the one matched to a single client.
  const cbA = await listFollowUps(db, a, "callback");
  assert.deepEqual(cbA.map((x) => [x.due_date, x.reason]), [["2027-02-10", "Rappeler en février"]]);
  assert.equal((await listFollowUps(db, b, "callback")).length, 0);
  // Email request from the "mail" outcome, for client B.
  assert.equal((await listFollowUps(db, b, "email_request")).length, 1);
  assert.equal((await listFollowUps(db, a, "email_request")).length, 0);
  // The success call puts Anne in À traiter.
  const triage = await listToTriage(db);
  assert.deepEqual(triage.map((t) => [t.email, t.origin, t.outcome]), [["anne@exemple.test", "flunter", "RDV pris"]]);
  // The cursor is today: the next run re-reads from yesterday only.
  const cursor = (await db.prepare("SELECT cursor FROM flunter_workspaces WHERE id = 'ws-default'").first<{ cursor: string }>())!.cursor;
  assert.equal(cursor, "2026-12-12");
  assert.ok(f.seen.some((s) => s.url.searchParams.get("search[dateRange][from]") === "2026-09-13"), "first sync goes 90 days back");
});

test("a voicemail is not an email request; built-in outcome codes are shown in French", async () => {
  const { db, a } = await setup();
  const calls = [4, 9, 41, 34].map((o) => call(`o${o}`, "anne@exemple.test", { callOutcome: o }));
  await syncFlunter(db, ENC, { fetchFn: fakeFlunter({ calls, tasks: [] }).fn, now: NOW });
  const labels = Object.fromEntries((await rows(db, "SELECT external_id, outcome FROM calls")).map((c) => [c.external_id, c.outcome]));
  assert.deepEqual(labels, { o4: "Envoyer des infos par mail", o9: "Messagerie vocale", o41: "Voicemail", o34: "Refus" });
  assert.deepEqual((await listFollowUps(db, a, "email_request")).map((x) => x.reason), ["Envoyer des infos par mail"]);
});

test("re-running stores each call once and never undoes an admin's attribution", async () => {
  const { db, a, b } = await setup();
  const state = { calls: [call("k1", "anne@exemple.test", { createdAt: "2026-12-12T08:00:00Z" }), call("k3", "both@exemple.test", { createdAt: "2026-12-12T08:00:00Z" })], tasks: [] };
  await syncFlunter(db, ENC, { fetchFn: fakeFlunter(state).fn, now: NOW });
  const k3 = (await listUnattributedCalls(db)).find((c) => c.contact_email === "both@exemple.test")!;
  await attributeCall(db, k3.id, b);
  // Same calls again, the outcome changed in Flunter.
  state.calls[0].callOutcome = 17;
  const f = fakeFlunter(state);
  await syncFlunter(db, ENC, { fetchFn: f.fn, now: NOW });
  assert.ok(f.seen.some((s) => s.url.searchParams.get("search[dateRange][from]") === "2026-12-11"));
  const all = await rows(db, "SELECT external_id, client_id, outcome FROM calls WHERE source = 'flunter' ORDER BY external_id");
  assert.deepEqual(all, [
    { external_id: "k1", client_id: a, outcome: "RDV pris" },
    { external_id: "k3", client_id: b, outcome: "Pas intéressé" },
  ]);
});

test("a waiting call is attributed once the Lemlist prospect arrives; setters linked later get their calls", async () => {
  const { db, a, addProspect } = await setup();
  await db.prepare("UPDATE users SET email = 'autre@runia.test'").run(); // no automatic link by email
  const state = { calls: [call("k1", "late@exemple.test")], tasks: [] };
  await syncFlunter(db, ENC, { fetchFn: fakeFlunter(state).fn, now: NOW });
  assert.equal((await listUnattributedCalls(db)).length, 1);
  await addProspect(a, "late@exemple.test");
  await syncFlunter(db, ENC, { fetchFn: fakeFlunter({ calls: [], tasks: [] }).fn, now: NOW });
  const c = (await db.prepare("SELECT client_id, prospect_id, setter_user_id FROM calls").first<Record<string, unknown>>())!;
  assert.equal(c.client_id, a);
  assert.ok(c.prospect_id);
  assert.equal(c.setter_user_id, null);
  const setterId = (await db.prepare("SELECT user_id FROM setters").first<{ user_id: string }>())!.user_id;
  await setSetterFlunterId(db, setterId, "fl-user-1");
  assert.equal((await db.prepare("SELECT setter_user_id FROM calls").first<{ setter_user_id: string }>())!.setter_user_id, setterId);
});

test("attributing by hand makes a prospect and takes the same contact's other calls along", async () => {
  const { db, b } = await setup();
  await syncFlunter(db, ENC, {
    fetchFn: fakeFlunter({ calls: [call("k1", "new@exemple.test"), call("k2", "new@exemple.test", { createdAt: "2026-12-11T09:00:00Z" })], tasks: [] }).fn,
    now: NOW,
  });
  const [first] = await listUnattributedCalls(db);
  await attributeCall(db, first.id, b);
  assert.equal((await listUnattributedCalls(db)).length, 0);
  const p = await rows(db, "SELECT client_id, source, email FROM prospects WHERE email = 'new@exemple.test'");
  assert.deepEqual(p, [{ client_id: b, source: "flunter", email: "new@exemple.test" }]);
  assert.equal((await rows(db, "SELECT DISTINCT prospect_id FROM calls")).length, 1);
});

test("confirming a meeting takes the booking call's date and summary", async () => {
  const { db, a, setter } = await setup();
  const at = new Date(Date.now() - 2 * 86_400_000).toISOString();
  await syncFlunter(db, ENC, {
    fetchFn: fakeFlunter({ calls: [call("k1", "anne@exemple.test", { callOutcome: 17, createdAt: at, transcriptResume: "Intéressée par le SEO." })], tasks: [] }).fn,
  });
  const [lead] = await listToTriage(db);
  await confirmMeeting(db, setter, { prospectId: lead.prospect_id, date: "2027-01-05", time: "10:00", timezone: "Europe/Brussels" });
  const m = (await db.prepare("SELECT client_id, call_at, call_summary FROM meetings").first<Record<string, unknown>>())!;
  assert.deepEqual({ ...m }, { client_id: a, call_at: at, call_summary: "Intéressée par le SEO." });
  assert.equal((await listToTriage(db)).length, 0);
});

test("a lead confirmed weeks after the booking call still gets that call's summary", async () => {
  const { db, setter } = await setup();
  const at = new Date(Date.now() - 30 * 86_400_000).toISOString();
  const later = new Date(Date.now() - 20 * 86_400_000).toISOString();
  await syncFlunter(db, ENC, {
    fetchFn: fakeFlunter({
      calls: [
        call("k1", "anne@exemple.test", { callOutcome: 17, createdAt: at, transcriptResume: "Intéressée par le SEO." }),
        call("k2", "anne@exemple.test", { createdAt: later, transcriptResume: "Pas de réponse." }),
      ],
      tasks: [],
    }).fn,
  });
  const [lead] = await listToTriage(db);
  await confirmMeeting(db, setter, { prospectId: lead.prospect_id, date: "2027-03-05", time: "10:00" });
  const m = (await db.prepare("SELECT call_at, call_summary FROM meetings").first<Record<string, unknown>>())!;
  assert.deepEqual({ ...m }, { call_at: at, call_summary: "Intéressée par le SEO." });
});

test("a big backlog is read over several runs within the request budget", async () => {
  const { db } = await setup();
  const calls = Array.from({ length: 2500 }, (_, i) => call(`k${i}`, null, { createdAt: new Date(Date.UTC(2026, 9, 1) + i * 3_000_000).toISOString() }));
  const r1 = (await syncFlunter(db, ENC, { fetchFn: fakeFlunter({ calls, tasks: [] }).fn, maxRequests: 3, now: NOW }))!;
  assert.equal(r1.done, false);
  assert.ok(r1.requests <= 3);
  for (let i = 0; i < 5 && !(await syncFlunter(db, ENC, { fetchFn: fakeFlunter({ calls, tasks: [] }).fn, maxRequests: 4, now: NOW }))!.done; i++);
  assert.equal((await db.prepare("SELECT count(*) AS n FROM calls").first<{ n: number }>())!.n, 2500);
});

test("Flunter errors are recorded, not thrown", async () => {
  const { db } = await setup();
  const r = (await syncFlunter(db, ENC, { fetchFn: fakeFlunter({ calls: [], tasks: [], fail: true }).fn, now: NOW }))!;
  assert.match(r.error ?? "", /HTTP 500/);
  const acc = (await db.prepare("SELECT last_error, last_ok_at, cursor FROM flunter_account").first<Record<string, unknown>>())!;
  assert.match(String(acc.last_error), /HTTP 500/);
  assert.equal(acc.last_ok_at, null);
  assert.equal(acc.cursor, null);
});

test("normalizeCall keeps no transcript and drops calls in progress", () => {
  const labels = new Map([[17, "RDV pris"]]);
  const c = normalizeCall(call("k1", "x@exemple.test", { transcript: "texte complet", callOutcome: 17 }), labels)!;
  assert.ok(!JSON.stringify(c).includes("texte complet"));
  assert.equal(normalizeCall(call("k2", null, { callStatus: 1 }), labels), null);
  assert.equal(normalizeCall(call("k3", null, { callStatus: 7, callOutcome: 40 }), labels)!.answered, 0, "voicemail is not answered");
});

test("a linked campaign gives its calls to its client, and only those", async () => {
  const { db, a, b } = await setup();
  const other = { uuid: "camp-2", name: "Autre campagne" };
  const state = {
    calls: [
      call("k1", "new@exemple.test", { callOutcome: 26 }),
      call("k2", "new@exemple.test", { createdAt: "2026-12-11T09:00:00Z", contact: { uuid: "c-other", email: "new@exemple.test", name: "Même personne" } }),
      call("k3", "both@exemple.test"), // in two clients: the campaign settles it
      call("k4", null), // no email at all
      call("k5", null, { contact: { uuid: "c-k4", email: null, name: "Contact k4" } }), // same contact as k4
      call("k6", "bob@exemple.test"), // B's prospect, attributed by email before the link: untouched
      call("k7", "unknown@exemple.test", { campaign: other }),
      call("k8", "stray@exemple.test", { campaign: null }),
    ],
    tasks: [],
  };
  await syncFlunter(db, ENC, { fetchFn: fakeFlunter(state).fn, now: NOW });
  assert.deepEqual((await listFlunterCampaigns(db)).map((c) => [c.id, c.client_id, c.calls, c.waiting]).sort(), [["camp", null, 6, 5], ["camp-2", null, 1, 1]]);

  assert.equal(await linkFlunterCampaign(db, "camp", a), 5);
  const owners = async () => Object.fromEntries((await rows(db, "SELECT external_id, client_id FROM calls")).map((c) => [c.external_id, c.client_id]));
  assert.deepEqual(await owners(), { k1: a, k2: a, k3: a, k4: a, k5: a, k6: b, k7: null, k8: null });
  // Same email or same contact = one prospect; every attributed call has a prospect of its own client.
  assert.equal((await rows(db, "SELECT id FROM prospects WHERE client_id = ? AND source = 'flunter'", a)).length, 2);
  assert.equal((await rows(db, "SELECT k.id FROM calls k LEFT JOIN prospects p ON p.id = k.prospect_id AND p.client_id = k.client_id WHERE k.client_id IS NOT NULL AND p.id IS NULL")).length, 0);
  assert.equal((await listFollowUps(db, a, "email_request")).length, 1);

  // Later calls follow the link, even when the email alone says another client; re-reading changes nothing.
  state.calls.push(call("k9", "bob@exemple.test", { createdAt: "2026-12-12T08:00:00Z" }));
  await syncFlunter(db, ENC, { fetchFn: fakeFlunter(state).fn, now: NOW });
  assert.equal((await owners()).k9, a);
  assert.equal((await listFollowUps(db, a, "email_request")).length, 1);
});

test("changing or removing a campaign link takes back only what the link attributed", async () => {
  const { db, a, b } = await setup();
  const state = { calls: [call("k1", "new@exemple.test", { callOutcome: 26 }), call("k2", "anne@exemple.test")], tasks: [] };
  await syncFlunter(db, ENC, { fetchFn: fakeFlunter(state).fn, now: NOW });
  await linkFlunterCampaign(db, "camp", a);
  assert.equal(await linkFlunterCampaign(db, "camp", b), 1);
  const owners = () => rows(db, "SELECT external_id, client_id FROM calls ORDER BY external_id");
  assert.deepEqual(await owners(), [{ external_id: "k1", client_id: b }, { external_id: "k2", client_id: a }]);
  assert.equal((await rows(db, "SELECT id FROM prospects WHERE client_id = ? AND source = 'flunter'", a)).length, 0, "nothing left at the wrong client");
  assert.equal((await listFollowUps(db, a, "email_request")).length, 0);
  assert.equal((await listFollowUps(db, b, "email_request")).length, 1);

  await linkFlunterCampaign(db, "camp", "");
  assert.deepEqual(await owners(), [{ external_id: "k1", client_id: null }, { external_id: "k2", client_id: a }]);
  await assert.rejects(() => linkFlunterCampaign(db, "nope", a), /introuvable/);
  await db.prepare("UPDATE clients SET status = 'archived' WHERE id = ?").bind(b).run();
  await assert.rejects(() => linkFlunterCampaign(db, "camp", b), /archivé/);
});

test("matching calls by email looks prospects up by email, never a whole client (D1 daily row reads)", async () => {
  const { db } = await setup();
  for (const sql of [REATTRIBUTE, ADD_PROSPECTS, ATTRIBUTE]) {
    const plan = (await rows(db, `EXPLAIN QUERY PLAN ${sql}`)).map((r) => String((r as { detail: string }).detail));
    const lookups = plan.filter((d) => d.includes("prospects_email"));
    assert.ok(lookups.length && lookups.every((d) => d.includes("prospects_email (<expr>=?)")), plan.join("\n"));
    assert.ok(!plan.some((d) => /prospects_client|SCAN p\b/.test(d)), plan.join("\n"));
  }
});

test("a campaign with exactly a client's name is linked by itself; anything uncertain is not", async () => {
  const { db, a, b } = await setup();
  const twin = await createClient(db, { name: "Jumeau" });
  await createClient(db, { name: "Jumeau" });
  const camp = (uuid: string, name: string) => ({ campaign: { uuid, name }, createdAt: "2026-12-12T08:00:00Z" });
  const state = {
    calls: [
      call("k1", "new@exemple.test", camp("c1", "  CLIENT  Â ")),
      call("k2", null, camp("c2", "Client A - test")),
      call("k3", null, camp("c3", "Jumeau")),
    ],
    tasks: [],
  };
  const sync = () => syncFlunter(db, ENC, { fetchFn: fakeFlunter(state).fn, now: NOW });
  const owners = async () => Object.fromEntries((await rows(db, "SELECT external_id AS k, client_id AS c FROM calls")).map((r) => [r.k, r.c]));
  await sync();
  assert.deepEqual(await owners(), { k1: a, k2: null, k3: null });
  assert.equal((await listFlunterCampaigns(db)).find((c) => c.id === "c1")?.by_admin, 0);

  // A client added later is linked at the next sync.
  state.calls.push(call("k4", null, camp("c4", "Client Neuf")));
  await sync();
  const neuf = await createClient(db, { name: "Client Neuf" });
  await sync();
  assert.equal((await owners()).k4, neuf);

  // Renamed in Flunter: it may be for someone else now, so nobody keeps or gets the calls until an admin decides.
  state.calls = [call("k1", "new@exemple.test", camp("c1", "Client B")), call("k5", null, camp("c1", "Client B"))];
  await sync();
  await sync();
  assert.deepEqual([(await owners()).k1, (await owners()).k5], [null, null]);

  // The admin's choice wins over the name, also when it is "no link".
  await linkFlunterCampaign(db, "c4", "");
  await linkFlunterCampaign(db, "c3", twin);
  await linkFlunterCampaign(db, "c1", a);
  await sync();
  const o = await owners();
  assert.deepEqual([o.k1, o.k3, o.k4], [a, twin, null]);
  assert.ok(!Object.values(o).includes(b));
});

const WS = [DEFAULT_WS, { uuid: "ws-a", name: "client a", isDefault: false }, { uuid: "ws-x", name: "MCF FR", isDefault: false }];
const inWs = (ws: string, extra: Call = {}) => ({ ws, createdAt: "2026-12-12T08:00:00Z", ...extra });

test("every workspace is read, not only the default one", async () => {
  const { db } = await setup();
  const state = { calls: [call("k1", null, inWs("ws-default")), call("k2", null, inWs("ws-a")), call("k3", null, inWs("ws-x"))], tasks: [], workspaces: WS };
  const { fn, seen } = fakeFlunter(state);
  await syncFlunter(db, ENC, { fetchFn: fn, now: NOW });
  const stored = await rows(db, "SELECT external_id AS k, flunter_workspace_id AS w FROM calls ORDER BY external_id");
  assert.deepEqual(stored.map((r) => [r.k, r.w]), [["k1", "ws-default"], ["k2", "ws-a"], ["k3", "ws-x"]]);
  assert.deepEqual((await listFlunterWorkspaces(db)).map((w) => w.name), ["Défaut", "client a", "MCF FR"], "default first");
  assert.ok(seen.every((r) => r.method === "GET"), "read only");
  assert.ok(seen.filter((r) => r.url.pathname === "/v1/calls").every((r) => r.url.searchParams.get("workspaceUuid")), "always says which workspace");
});

test("a workspace named after a client gives that client all its calls and callbacks", async () => {
  const { db, a, b } = await setup();
  const state = {
    calls: [
      call("k1", null, inWs("ws-a")), // no email
      call("k2", "bob@exemple.test", inWs("ws-a")), // B's prospect by email, but in A's workspace
      call("k3", "bob@exemple.test", inWs("ws-default")), // default workspace: by email as before
    ],
    tasks: [{ uuid: "t1", status: 1, title: "Rappeler mardi", scheduledAt: "2026-12-16T09:00:00Z", contact: { uuid: "c-k1", email: null }, ws: "ws-a" }],
    workspaces: WS,
  };
  const sync = () => syncFlunter(db, ENC, { fetchFn: fakeFlunter(state).fn, now: NOW });
  await sync();
  await sync(); // the callback finds the prospect made from the linked call
  const owners = Object.fromEntries((await rows(db, "SELECT external_id AS k, client_id AS c FROM calls")).map((r) => [r.k, r.c]));
  assert.deepEqual(owners, { k1: a, k2: a, k3: b });
  const ws = (await listFlunterWorkspaces(db)).find((w) => w.id === "ws-a")!;
  assert.deepEqual([ws.client_id, ws.by_admin], [a, 0]);
  assert.equal((await listFlunterWorkspaces(db)).find((w) => w.id === "ws-x")!.client_id, null, "no client of that name");
  const callbacks = await rows(db, "SELECT client_id, flunter_workspace_id AS w FROM follow_ups WHERE kind = 'callback'");
  assert.deepEqual(callbacks.map((r) => [r.client_id, r.w]), [[a, "ws-a"]]);
});

test("a campaign link wins over its workspace's; removing the workspace link takes back only what it gave", async () => {
  const { db, a, b } = await setup();
  const state = {
    calls: [call("k1", null, inWs("ws-x", { campaign: { uuid: "c1", name: "Campagne 1" } })), call("k2", null, inWs("ws-x", { campaign: { uuid: "c2", name: "Campagne 2" } }))],
    tasks: [{ uuid: "t1", status: 1, title: "Rappel", contact: { uuid: "c-k2", email: null }, ws: "ws-x" }],
    workspaces: WS,
  };
  const sync = () => syncFlunter(db, ENC, { fetchFn: fakeFlunter(state).fn, now: NOW });
  await sync();
  assert.equal(await linkFlunterWorkspace(db, "ws-x", a), 2);
  await linkFlunterCampaign(db, "c1", b);
  await sync();
  let owners = Object.fromEntries((await rows(db, "SELECT external_id AS k, client_id AS c FROM calls")).map((r) => [r.k, r.c]));
  assert.deepEqual(owners, { k1: b, k2: a });
  assert.equal((await listFlunterCampaigns(db)).find((c) => c.id === "c2")?.workspace_name, "MCF FR");
  assert.equal((await rows(db, "SELECT 1 FROM follow_ups WHERE kind = 'callback' AND client_id = ?", a)).length, 1);

  await linkFlunterWorkspace(db, "ws-x", "");
  owners = Object.fromEntries((await rows(db, "SELECT external_id AS k, client_id AS c FROM calls")).map((r) => [r.k, r.c]));
  assert.deepEqual(owners, { k1: b, k2: null }, "the campaign link stays; the rest waits in À attribuer");
  assert.equal((await rows(db, "SELECT 1 FROM follow_ups WHERE kind = 'callback'")).length, 0);
  await sync();
  assert.equal((await listFlunterWorkspaces(db)).find((w) => w.id === "ws-x")!.by_admin, 1, "the admin's choice is kept");
});

test("a client's workspace set on its page: one per client, never taken from another, never the default one", async () => {
  const { db, a, b } = await setup();
  const state = { calls: [call("k1", null, inWs("ws-a")), call("k2", null, inWs("ws-x"))], tasks: [], workspaces: WS };
  await syncFlunter(db, ENC, { fetchFn: fakeFlunter(state).fn, now: NOW });
  const links = async () => Object.fromEntries((await listFlunterWorkspaces(db)).map((w) => [w.id, w.client_id]));
  const owner = async (id: string) => (await rows(db, "SELECT client_id FROM calls WHERE external_id = ?", id))[0].client_id;
  for (const w of await listFlunterWorkspaces(db)) await linkFlunterWorkspace(db, w.id, "");

  assert.equal(await setClientWorkspace(db, a, "ws-a"), 1);
  assert.equal(await owner("k1"), a);
  await assert.rejects(setClientWorkspace(db, b, "ws-a"), /autre client/);
  await assert.rejects(setClientWorkspace(db, b, "ws-default"), /par défaut/);
  await assert.rejects(setClientWorkspace(db, b, "nope"), /introuvable/);
  assert.equal((await links())["ws-a"], a, "refused changes leave the link alone");

  // Another workspace replaces the first one, whose calls wait again.
  await setClientWorkspace(db, a, "ws-x");
  assert.equal((await links())["ws-a"], null);
  assert.equal((await links())["ws-x"], a);
  assert.deepEqual([await owner("k1"), await owner("k2")], [null, a]);

  await setClientWorkspace(db, a, "");
  assert.ok(Object.values(await links()).every((c) => c === null));
  assert.equal(await owner("k2"), null);
});

test("many workspaces are read in turn over several runs within the request budget", async () => {
  const { db } = await setup();
  const workspaces = [DEFAULT_WS, ...Array.from({ length: 6 }, (_, i) => ({ uuid: `ws-${i}`, name: `Espace ${i}`, isDefault: false }))];
  const state = { calls: workspaces.map((w) => call(`k-${w.uuid}`, null, inWs(w.uuid))), tasks: [], workspaces };
  let runs = 0;
  for (; runs < 5; runs++) {
    const { fn, seen } = fakeFlunter(state);
    const r = (await syncFlunter(db, ENC, { fetchFn: fn, now: NOW, maxRequests: 8 }))!;
    assert.ok(seen.length <= 8, `run ${runs}: ${seen.length} requests`);
    if (r.done) break;
  }
  assert.ok(runs >= 1 && runs < 5, "needs more than one run, then finishes");
  assert.equal((await rows(db, "SELECT 1 FROM calls")).length, workspaces.length);
});
