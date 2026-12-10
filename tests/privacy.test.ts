import { test } from "node:test";
import assert from "node:assert/strict";
import { createTestDb } from "./d1-shim.ts";
import { AdminError, createClient, inviteUser, updateClient } from "../src/lib/admin.ts";
import { seedDemo } from "../src/lib/demo.ts";
import { deleteClientForever, deleteProspectForever } from "../src/lib/privacy.ts";

const TABLES = ["prospects", "email_events", "calls", "meetings", "follow_ups", "lemlist_campaigns", "mission_steps"];
async function counts(db: ReturnType<typeof createTestDb>, clientId: string) {
  const out: Record<string, number> = {};
  for (const t of TABLES) out[t] = (await db.prepare(`SELECT count(*) AS n FROM ${t} WHERE client_id = ?`).bind(clientId).first<{ n: number }>())!.n;
  out.users = (await db.prepare("SELECT count(*) AS n FROM users WHERE client_id = ?").bind(clientId).first<{ n: number }>())!.n;
  return out;
}

test("deleting a client needs it archived and its exact name, removes all its data and nothing else", async () => {
  const db = createTestDb();
  const a = await createClient(db, { name: "Client A" });
  const b = await createClient(db, { name: "Client B" });
  await seedDemo(db, a);
  await seedDemo(db, b);
  await inviteUser(db, { email: "a@a.test", name: "A", role: "client", clientId: a });
  const bBefore = await counts(db, b);
  await assert.rejects(() => deleteClientForever(db, a, "Client A"), AdminError); // still active
  await updateClient(db, a, { name: "Client A", status: "archived" });
  await assert.rejects(() => deleteClientForever(db, a, "client a"), AdminError); // wrong name
  const r = await deleteClientForever(db, a, "Client A");
  assert.equal(r.prospects, 64);
  assert.ok(Object.values(await counts(db, a)).every((n) => n === 0));
  assert.equal(await db.prepare("SELECT 1 FROM clients WHERE id = ?").bind(a).first(), null);
  assert.deepEqual(await counts(db, b), bBefore);
  assert.ok((await db.prepare("SELECT count(*) AS n FROM users WHERE role = 'setter'").first<{ n: number }>())!.n > 0, "demo setters are kept");
});

test("deleting a prospect removes its events, calls, meetings and follow-ups only", async () => {
  const db = createTestDb();
  const a = await createClient(db, { name: "Client A" });
  await seedDemo(db, a);
  const p = (await db.prepare("SELECT prospect_id AS id FROM meetings WHERE client_id = ? LIMIT 1").bind(a).first<{ id: string }>())!.id;
  const before = await counts(db, a);
  const own = async (t: string) => (await db.prepare(`SELECT count(*) AS n FROM ${t} WHERE prospect_id = ?`).bind(p).first<{ n: number }>())!.n;
  const mine = { email_events: await own("email_events"), calls: await own("calls"), meetings: await own("meetings"), follow_ups: await own("follow_ups") };
  assert.equal((await deleteProspectForever(db, p)).clientId, a);
  const after = await counts(db, a);
  assert.equal(after.prospects, before.prospects - 1);
  for (const [t, n] of Object.entries(mine)) assert.equal(after[t], before[t] - n, t);
  await assert.rejects(() => deleteProspectForever(db, p), AdminError);
});
