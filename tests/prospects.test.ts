// Prospects list: per-lead numbers, filters, search, pagination. Fictitious data only.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createTestDb } from "./d1-shim.ts";
import { createClient } from "../src/lib/admin.ts";
import { seedDemo } from "../src/lib/demo.ts";
import { getProspect, listProspects, listProspectsAllClients, prospectCounts, prospectCountsAllClients, prospectStatus, PROSPECTS_PER_PAGE } from "../src/lib/prospects.ts";

async function setup() {
  const db = createTestDb();
  const a = await createClient(db, { name: "Client A" });
  await seedDemo(db, a);
  return { db, a };
}

test("per-lead numbers match the raw events", async () => {
  const { db, a } = await setup();
  const { rows } = await listProspects(db, a, { page: 1 });
  for (const p of rows.slice(0, 10)) {
    const raw = (await db
      .prepare(
        `SELECT (SELECT count(*) FROM email_events WHERE prospect_id = ?1 AND type = 'sent') AS sent,
                (SELECT count(*) FROM email_events WHERE prospect_id = ?1 AND type = 'opened') AS opened,
                (SELECT count(*) FROM calls WHERE prospect_id = ?1) AS calls,
                (SELECT count(*) FROM calls WHERE prospect_id = ?1 AND answered = 1) AS answered`,
      )
      .bind(p.id)
      .first<{ sent: number; opened: number; calls: number; answered: number }>())!;
    assert.deepEqual({ sent: p.sent, opened: p.opened, calls: p.calls, answered: p.answered }, { ...raw });
  }
  // Newest contact first.
  for (let i = 1; i < rows.length; i++) assert.ok((rows[i - 1].last_contact_at ?? "") >= (rows[i].last_contact_at ?? ""));
});

test("filters and counts agree, and each filter means what it says", async () => {
  const { db, a } = await setup();
  const counts = await prospectCounts(db, a);
  assert.equal(counts.tous, 64);
  assert.equal(counts.appeles + counts["pas-appeles"], 64);
  for (const [filter, n] of Object.entries(counts)) {
    const { rows, total } = await listProspects(db, a, { filter: filter as never, page: 1 });
    assert.equal(total, n, filter);
    if (filter === "rdv") assert.ok(rows.every((p) => p.meetings > 0));
    if (filter === "jamais-ouvert") assert.ok(rows.every((p) => p.sent > 0 && p.opened === 0));
    if (filter === "ouvert-sans-reponse") assert.ok(rows.every((p) => p.opened > 0 && p.replied === 0));
    if (filter === "pas-appeles") assert.ok(rows.every((p) => p.calls === 0));
  }
  assert.ok(counts.rdv > 0 && counts.interesses > 0);
});

test("search is case-insensitive, treats % and _ literally, and pagination covers everyone once", async () => {
  const { db, a } = await setup();
  const one = (await listProspects(db, a)).rows[0];
  const found = await listProspects(db, a, { search: one.last_name!.toUpperCase() });
  assert.ok(found.rows.some((p) => p.id === one.id));
  assert.equal((await listProspects(db, a, { search: "%" })).total, 0);
  assert.equal((await listProspects(db, a, { search: "_" })).total, 0);
  const p1 = await listProspects(db, a, { page: 1 });
  const p2 = await listProspects(db, a, { page: 2 });
  assert.equal(p1.rows.length, PROSPECTS_PER_PAGE);
  assert.equal(p1.rows.length + p2.rows.length, 64);
  assert.equal(new Set([...p1.rows, ...p2.rows].map((p) => p.id)).size, 64);
});

test("campaign filter and status", async () => {
  const { db, a } = await setup();
  const campaign = (await db.prepare("SELECT id FROM lemlist_campaigns WHERE client_id = ? ORDER BY name").bind(a).first<{ id: string }>())!.id;
  const { total } = await listProspects(db, a, { campaignId: campaign });
  assert.ok(total > 0 && total < 64);
  const withMeeting = (await listProspects(db, a, { filter: "rdv" })).rows[0];
  assert.equal(prospectStatus(withMeeting).text, "Rendez-vous");
  assert.equal((await getProspect(db, a, withMeeting.id))?.meetings, withMeeting.meetings);
});

test("search ignores accents and case on both sides", async () => {
  const { db, a } = await setup();
  const id = (await db.prepare("SELECT id FROM prospects WHERE client_id = ? AND first_name LIKE 'É%' LIMIT 1").bind(a).first<{ id: string }>())?.id;
  assert.ok(id, "demo data has a name starting with É");
  const name = (await db.prepare("SELECT first_name FROM prospects WHERE id = ?").bind(id).first<{ first_name: string }>())!.first_name;
  const plain = name.normalize("NFD").replace(/[̀-ͯ]/g, "");
  for (const q of [name, name.toUpperCase(), plain.toLowerCase(), plain.toUpperCase()]) {
    assert.ok((await listProspects(db, a, { search: q })).rows.some((p) => p.id === id), q);
  }
});

test("every client in one list (admin): same numbers as client by client, each row with its client", async () => {
  const { db, a } = await setup();
  const b = await createClient(db, { name: "Client B" });
  await seedDemo(db, b);
  const all: Awaited<ReturnType<typeof listProspectsAllClients>>["rows"] = [];
  for (let page = 1; page <= 3; page++) all.push(...(await listProspectsAllClients(db, { page })).rows);
  assert.equal((await listProspectsAllClients(db)).total, 128);
  assert.equal(new Set(all.map((p) => p.id)).size, 128);
  for (const [id, name] of [[a, "Client A"], [b, "Client B"]]) {
    const own = [...(await listProspects(db, id, { page: 1 })).rows, ...(await listProspects(db, id, { page: 2 })).rows];
    const same = all.filter((p) => p.client_id === id);
    assert.equal(same.length, 64);
    assert.ok(same.every((p) => p.client_name === name));
    const byId = new Map(same.map((p) => [p.id, p]));
    for (const p of own) assert.deepEqual({ ...byId.get(p.id) }, { ...p });
  }
  const [ca, cb, counts] = [await prospectCounts(db, a), await prospectCounts(db, b), await prospectCountsAllClients(db)];
  for (const k of Object.keys(counts) as (keyof typeof counts)[]) assert.equal(counts[k], ca[k] + cb[k], k);
  // Filters and search still work over every client.
  const rdv = await listProspectsAllClients(db, { filter: "rdv" });
  assert.equal(rdv.total, counts.rdv);
  assert.ok(rdv.rows.every((p) => p.meetings > 0));
  const one = all.find((p) => p.email)!;
  assert.ok((await listProspectsAllClients(db, { search: one.email! })).rows.some((p) => p.id === one.id));
});

test("every client means every active client: an archived client's prospects show only when it is chosen", async () => {
  const { db, a } = await setup();
  const b = await createClient(db, { name: "Client B" });
  await seedDemo(db, b);
  assert.equal((await listProspectsAllClients(db)).total, 128);
  await db.prepare("UPDATE clients SET status = 'archived' WHERE id = ?").bind(b).run();
  const all = await listProspectsAllClients(db);
  assert.equal(all.total, 64);
  assert.ok(all.rows.every((p) => p.client_id === a));
  assert.deepEqual(await prospectCountsAllClients(db), await prospectCounts(db, a));
  assert.equal((await listProspects(db, b)).total, 64, "still there when the archived client is chosen");
});

test("a missing client id is an error, never every client", async () => {
  const { db } = await setup();
  for (const none of ["", null, undefined] as never[]) {
    await assert.rejects(async () => listProspects(db, none));
    await assert.rejects(async () => prospectCounts(db, none));
    await assert.rejects(async () => getProspect(db, none, "x"));
  }
});
