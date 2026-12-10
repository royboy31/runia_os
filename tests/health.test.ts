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
