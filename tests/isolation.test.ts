// Client isolation: client A must never see client B's data, nor unattributed events.
// Every method of clientScope needs a test here.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createTestDb } from "./d1-shim.ts";
import type { Db } from "../src/lib/db.ts";
import { clientScope, ForbiddenScope } from "../src/lib/client-scope.ts";
import { createClient, inviteUser, setMissionStepDone, listMissionSteps } from "../src/lib/admin.ts";
import { getSessionUser, login, setPasswordWithToken } from "../src/lib/auth.ts";

const PW = "correct horse battery";

async function addEvent(db: Db, clientId: string | null, externalId: string) {
  const id = crypto.randomUUID();
  await db
    .prepare("INSERT INTO provider_events (id, provider, external_id, client_id, type, occurred_at, payload) VALUES (?, 'flunter', ?, ?, 'call', ?, '{}')")
    .bind(id, externalId, clientId, new Date().toISOString())
    .run();
  return id;
}

async function setup() {
  const db = createTestDb();
  const a = await createClient(db, { name: "Client A" });
  const b = await createClient(db, { name: "Client B" });
  const users: Record<string, Awaited<ReturnType<typeof getSessionUser>>> = {};
  for (const [email, role, clientId] of [
    ["a@a.test", "client", a],
    ["b@b.test", "client", b],
    ["admin@runia.test", "admin", null],
    ["setter@runia.test", "setter", null],
  ] as const) {
    const inv = await inviteUser(db, { email, name: email, role, clientId });
    await setPasswordWithToken(db, inv.token, "invite", PW);
    users[email] = await getSessionUser(db, (await login(db, email, PW))!.token);
  }
  const eventA = await addEvent(db, a, "call-a");
  const eventB = await addEvent(db, b, "call-b");
  const unattributed = await addEvent(db, null, "call-unknown");
  return { db, a, b, users, eventA, eventB, unattributed };
}

test("the scope's client id comes from the session user", async () => {
  const { db, a, b, users } = await setup();
  assert.equal(clientScope(db, users["a@a.test"]).clientId, a);
  assert.equal(clientScope(db, users["b@b.test"]).clientId, b);
});

test("admins, setters and anonymous visitors cannot get a client scope", async () => {
  const { db, users } = await setup();
  assert.throws(() => clientScope(db, users["admin@runia.test"]), ForbiddenScope);
  assert.throws(() => clientScope(db, users["setter@runia.test"]), ForbiddenScope);
  assert.throws(() => clientScope(db, null), ForbiddenScope);
});

test("client() returns only the user's own client", async () => {
  const { db, users } = await setup();
  assert.equal((await clientScope(db, users["a@a.test"]).client())?.name, "Client A");
  assert.equal((await clientScope(db, users["b@b.test"]).client())?.name, "Client B");
});

test("missionSteps() returns only the user's own timeline", async () => {
  const { db, a, b, users } = await setup();
  const stepB = (await listMissionSteps(db, b))[0];
  await setMissionStepDone(db, b, stepB.id, true);
  const seenByA = await clientScope(db, users["a@a.test"]).missionSteps();
  assert.equal(seenByA.length, 6);
  assert.ok(seenByA.every((s) => s.done_at === null), "A does not see B's ticked step");
  assert.ok(!seenByA.some((s) => s.id === stepB.id));
  // Ticking a step with the wrong client id does nothing.
  await setMissionStepDone(db, a, stepB.id, false);
  assert.ok((await listMissionSteps(db, b))[0].done_at);
});

test("events() never returns another client's or unattributed events", async () => {
  const { db, users, eventA, eventB, unattributed } = await setup();
  const ids = (await clientScope(db, users["a@a.test"]).events()).map((e) => e.id);
  assert.deepEqual(ids, [eventA]);
  assert.ok(!ids.includes(eventB));
  assert.ok(!ids.includes(unattributed));
  assert.deepEqual((await clientScope(db, users["a@a.test"]).events({ provider: "flunter" })).map((e) => e.id), [eventA]);
  assert.deepEqual(await clientScope(db, users["a@a.test"]).events({ provider: "lemlist" }), []);
});

test("event(id) with another client's id returns nothing (URL tampering)", async () => {
  const { db, users, eventA, eventB, unattributed } = await setup();
  const scopeA = clientScope(db, users["a@a.test"]);
  assert.equal((await scopeA.event(eventA))?.id, eventA);
  assert.equal(await scopeA.event(eventB), null);
  assert.equal(await scopeA.event(unattributed), null);
});

test("an archived client's users see nothing", async () => {
  const { db, a, users } = await setup();
  await db.prepare("UPDATE clients SET status = 'archived' WHERE id = ?").bind(a).run();
  assert.equal(await clientScope(db, users["a@a.test"]).client(), null);
});

test("the same provider event stored twice is kept once", async () => {
  const { db, a } = await setup();
  await assert.rejects(() => addEvent(db, a, "call-a"), /UNIQUE/);
});
