import { test } from "node:test";
import assert from "node:assert/strict";
import { createTestDb } from "./d1-shim.ts";
import { createClient } from "../src/lib/admin.ts";
import { seedDemo } from "../src/lib/demo.ts";
import { healthReport, syncLevel, type ClientSyncHealth } from "../src/lib/health.ts";

const base: ClientSyncHealth = { id: "x", name: "X", has_key: 1, last_run_at: null, last_ok_at: null, last_error: null, backfilling: 0, events: 0, latest_event_at: null };
const now = Date.parse("2026-12-10T12:00:00Z");

test("sync level", () => {
  assert.equal(syncLevel({ ...base, has_key: 0 }, now).level, "warn");
  assert.equal(syncLevel(base, now).level, "warn");
  const fresh = { ...base, last_run_at: "2026-12-10T11:30:00Z", last_ok_at: "2026-12-10T11:30:00Z" };
  assert.equal(syncLevel(fresh, now).level, "ok");
  assert.equal(syncLevel({ ...fresh, last_error: "Clé refusée" }, now).level, "danger");
  assert.equal(syncLevel({ ...fresh, last_ok_at: "2026-12-10T09:00:00Z" }, now).level, "danger");
});

test("health report counts", async () => {
  const db = createTestDb();
  const a = await createClient(db, { name: "A" });
  await seedDemo(db, a);
  const r = await healthReport(db);
  assert.equal(r.clients.length, 1);
  assert.equal(r.clients[0].has_key, 0);
  assert.ok(r.clients[0].events > 0);
  assert.equal(r.counts.unattributed, 4);
  assert.equal(r.counts.flunter_calls, 0);
  assert.equal(r.weekly.n, 0);
});

// ---- Daily check ----
import { dailyHealth, findProblems, isDailyCheckHour, recentChecks, runDailyCheck } from "../src/lib/health.ts";
import { MailError, type MailConfig } from "../src/lib/mail.ts";

const cfg: MailConfig = { apiKey: "k", from: "no-reply@example.test", fromName: "Runia" };
const at = new Date("2026-12-10T06:00:00Z");

async function withAdmin() {
  const db = createTestDb();
  await db
    .prepare("INSERT INTO users (id, email, name, role, password_hash, active, created_at) VALUES ('adm', 'admin@example.test', 'Ada', 'admin', 'x', 1, ?)")
    .bind(at.toISOString())
    .run();
  return db;
}
const brokenFlunter = (db: ReturnType<typeof createTestDb>) =>
  db
    .prepare("INSERT INTO flunter_account (id, key_enc, key_last4, connected_at, last_run_at, last_ok_at, last_error) VALUES (1, 'e', '1234', ?1, ?1, NULL, 'Clé refusée')")
    .bind(at.toISOString())
    .run();

test("daily check: stored once per day, waiting items are warnings only", async () => {
  const db = await withAdmin();
  const a = await createClient(db, { name: "A" });
  await seedDemo(db, a);
  const problems = await findProblems(db, at);
  assert.ok(problems.length > 0);
  assert.ok(problems.every((p) => p.level === "warn")); // no key, calls to attribute: nobody is paged for that
  const sent: string[] = [];
  const first = await dailyHealth(db, cfg, "https://app.test", at, async (_c, to) => void sent.push(...to.map((t) => t.email)));
  assert.equal(first?.level, "warn");
  assert.deepEqual(sent, []);
  assert.equal(await runDailyCheck(db, new Date("2026-12-10T15:00:00Z")), null); // same Brussels day
  assert.ok(await runDailyCheck(db, new Date("2026-12-11T06:00:00Z")));
  assert.deepEqual((await recentChecks(db)).map((c) => c.day), ["2026-12-11", "2026-12-10"]);
});

test("daily check: a broken sync emails the admins once, and a healthy day says ok", async () => {
  const db = await withAdmin();
  assert.equal((await runDailyCheck(db, new Date("2026-12-09T06:00:00Z")))?.level, "ok");
  await brokenFlunter(db);
  const sent: string[] = [];
  let body = "";
  const c = await dailyHealth(db, cfg, "https://app.test", at, async (_c, to, mail) => {
    sent.push(...to.map((t) => t.email));
    body = mail.text;
  });
  assert.equal(c?.level, "danger");
  assert.deepEqual(sent, ["admin@example.test"]);
  assert.match(body, /Flunter : erreur au dernier passage/);
  assert.ok(!body.includes("Clé refusée")); // provider error text stays on the Santé page
  assert.ok((await recentChecks(db))[0].mailed_at);
  assert.equal(await dailyHealth(db, cfg, "https://app.test", at, async () => assert.fail("second email")), null);
});

test("daily check: no email configured or a mail failure still stores the result", async () => {
  const db = await withAdmin();
  await brokenFlunter(db);
  const c = await dailyHealth(db, null, "https://app.test", at);
  assert.equal(c?.level, "danger");
  assert.equal((await recentChecks(db))[0].mailed_at, null);
  const next = new Date("2026-12-11T06:00:00Z");
  const d = await dailyHealth(db, cfg, "https://app.test", next, async () => {
    throw new MailError("Brevo a refusé l'envoi (erreur 500).");
  });
  assert.equal(d?.mailed_at, null);
  assert.equal((await recentChecks(db)).length, 2);
});

test("the daily check waits for 07:00 in Brussels, winter and summer, and never runs at midnight", () => {
  assert.equal(isDailyCheckHour(new Date("2026-12-27T23:00:00Z")), false, "00:00 in Brussels, a new day but still night");
  assert.equal(isDailyCheckHour(new Date("2026-12-28T05:30:00Z")), false, "06:30 in winter");
  assert.equal(isDailyCheckHour(new Date("2026-12-28T06:00:00Z")), true, "07:00 in winter");
  assert.equal(isDailyCheckHour(new Date("2026-12-28T22:30:00Z")), true, "23:30 the same day");
  assert.equal(isDailyCheckHour(new Date("2026-07-01T04:30:00Z")), false, "06:30 in summer");
  assert.equal(isDailyCheckHour(new Date("2026-07-01T05:00:00Z")), true, "07:00 in summer");
  assert.equal(isDailyCheckHour(new Date("2026-07-01T22:00:00Z")), false, "00:00 in summer");
});
