// Client isolation: client A must never see client B's data, nor unattributed calls.
// Every method of clientScope needs a test here. Uses fictitious demo data only.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createTestDb } from "./d1-shim.ts";
import { clientScope, ForbiddenScope } from "../src/lib/client-scope.ts";
import { createClient, inviteUser, setMissionStepDone, setTimelineVisible, listMissionSteps } from "../src/lib/admin.ts";
import { getSessionUser, login, setPasswordWithToken } from "../src/lib/auth.ts";
import { seedDemo } from "../src/lib/demo.ts";
import { lastMonths, monthRange, currentMonth, daysRange, addDays, localDate } from "../src/lib/time.ts";
import { MeetingError } from "../src/lib/meetings.ts";

const PW = "correct horse battery";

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
  await seedDemo(db, a);
  await seedDemo(db, b);
  return { db, a, b, A: clientScope(db, users["a@a.test"]), B: clientScope(db, users["b@b.test"]), users };
}

const ids = <T extends { id: string }>(rows: T[]) => new Set(rows.map((r) => r.id));

test("the scope's client id comes from the session user", async () => {
  const { a, b, A, B } = await setup();
  assert.equal(A.clientId, a);
  assert.equal(B.clientId, b);
});

test("admins, setters and anonymous visitors cannot get a client scope", async () => {
  const { db, users } = await setup();
  assert.throws(() => clientScope(db, users["admin@runia.test"]), ForbiddenScope);
  assert.throws(() => clientScope(db, users["setter@runia.test"]), ForbiddenScope);
  assert.throws(() => clientScope(db, null), ForbiddenScope);
});

test("client() returns only the user's own client, still readable once archived", async () => {
  const { db, a, A, B } = await setup();
  assert.equal((await A.client())?.name, "Client A");
  assert.equal((await B.client())?.name, "Client B");
  await db.prepare("UPDATE clients SET status = 'archived' WHERE id = ?").bind(a).run();
  const archived = await A.client();
  assert.equal(archived?.name, "Client A");
  assert.equal(archived?.status, "archived");
  assert.equal((await B.client())?.status, "active");
});

test("missionSteps() returns only the user's own timeline", async () => {
  const { db, b, A } = await setup();
  const stepB = (await listMissionSteps(db, b))[0];
  await setMissionStepDone(db, b, stepB.id, true);
  const seenByA = await A.missionSteps();
  assert.equal(seenByA.length, 6);
  assert.ok(seenByA.every((s) => s.done_at === null), "A does not see B's ticked step");
  await setMissionStepDone(db, (await A.client())!.id, stepB.id, false); // wrong client: no effect
  assert.ok((await listMissionSteps(db, b))[0].done_at);
});

test("hiding the mission timeline changes only that client, keeps its steps, and can be undone", async () => {
  const { db, a, A, B } = await setup();
  assert.equal((await A.client())?.show_timeline, 1, "shown by default");
  await setTimelineVisible(db, a, false);
  assert.equal((await A.client())?.show_timeline, 0);
  assert.equal((await B.client())?.show_timeline, 1);
  assert.equal((await A.missionSteps()).length, 6);
  await setTimelineVisible(db, a, true);
  assert.equal((await A.client())?.show_timeline, 1);
});

test("meetings() and meeting(id) never return another client's meetings (URL tampering)", async () => {
  const { a, A, B } = await setup();
  const mine = await A.meetings({ when: "all" });
  const theirs = await B.meetings({ when: "all" });
  assert.ok(mine.length > 0 && theirs.length > 0);
  assert.ok(mine.every((m) => m.client_id === a));
  for (const id of ids(theirs)) assert.ok(!ids(mine).has(id));
  assert.equal((await A.meeting(mine[0].id))?.id, mine[0].id);
  assert.equal(await A.meeting(theirs[0].id), null);
});

test("setMeetingFeedback() cannot change another client's meeting", async () => {
  const { A, B } = await setup();
  const theirs = (await B.meetings({ when: "past" })).find((m) => m.status !== "cancelled")!;
  await assert.rejects(() => A.setMeetingFeedback(theirs.id, { qualification: "not_qualified", reason: "x", attendance: "no_show", note: "" }), MeetingError);
  assert.deepEqual(await B.meeting(theirs.id), theirs);
});

test("prospectHistory() returns nothing for another client's prospect", async () => {
  const { A, B } = await setup();
  const theirs = (await B.meetings({ when: "all" }))[0];
  assert.ok((await B.prospectHistory(theirs.prospect_id)).length > 0);
  assert.deepEqual(await A.prospectHistory(theirs.prospect_id), []);
});

test("followUps() returns only the user's own lists", async () => {
  const { A, B } = await setup();
  for (const kind of ["callback", "email_request"] as const) {
    const mine = await A.followUps(kind);
    assert.ok(mine.length > 0);
    for (const id of ids(await B.followUps(kind))) assert.ok(!ids(mine).has(id));
  }
});

test("totals, months and calls per day count only the user's own client, never unattributed calls", async () => {
  const { db, a, b, A } = await setup();
  const range = daysRange(addDays(localDate(new Date()), -90), localDate(new Date()));
  const ownCalls = (await db.prepare("SELECT count(*) AS n FROM calls WHERE client_id = ? AND called_at >= ? AND called_at < ?").bind(a, range.from, range.to).first<{ n: number }>())!.n;
  const unattributed = (await db.prepare("SELECT count(*) AS n FROM calls WHERE client_id IS NULL").first<{ n: number }>())!.n;
  assert.ok(unattributed > 0);
  assert.equal((await A.phoneTotals(range)).calls, ownCalls);
  const perDay = await A.callsPerDay(range);
  assert.equal(perDay.reduce((s, d) => s + d.calls, 0), ownCalls);

  const ownSent = (await db.prepare("SELECT count(*) AS n FROM email_events WHERE client_id = ? AND type = 'sent'").bind(a).first<{ n: number }>())!.n;
  assert.equal((await A.emailTotals({ from: "2000-01-01T00:00:00Z", to: "2100-01-01T00:00:00Z" })).sent, ownSent);
  const months = lastMonths(6);
  assert.equal((await A.monthlyTotals(months)).reduce((s, m) => s + m.sent, 0), ownSent);
  // Meeting verdicts: only A's meetings, the same numbers as counted straight from A's rows.
  const all = { from: "2000-01-01T00:00:00Z", to: "2100-01-01T00:00:00Z" };
  const v = await A.meetingVerdicts(all);
  const own = (await db
    .prepare(
      `SELECT count(*) AS held, count(CASE WHEN attendance = 'no_show' THEN 1 END) AS noShow, count(CASE WHEN qualification = 'qualified' THEN 1 END) AS qualified
         FROM meetings WHERE client_id = ? AND status <> 'cancelled' AND meeting_at < ?`,
    )
    .bind(a, new Date().toISOString())
    .first<{ held: number; noShow: number; qualified: number }>())!;
  assert.deepEqual([v.held, v.noShow, v.qualified], [own.held, own.noShow, own.qualified]);
  const allHeld = (await db.prepare("SELECT count(*) AS n FROM meetings WHERE status <> 'cancelled' AND meeting_at < ?").bind(new Date().toISOString()).first<{ n: number }>())!.n;
  assert.ok(allHeld > own.held, "B's meetings exist and are not counted for A");
  // A campaign id of client B gives A nothing.
  const campaignB = (await clientScope(db, { id: "x", email: "x", name: "x", role: "client", clientId: b }).campaigns())[0].id;
  assert.equal((await A.emailTotals(monthRange(currentMonth()), campaignB)).sent, 0);
});

test("awaitingFeedback() counts only the user's own past meetings without a verdict", async () => {
  const { db, a, A, B } = await setup();
  const own = (await A.meetings({ when: "past" })).filter((m) => m.status !== "cancelled" && (!m.qualification || !m.attendance));
  assert.ok(own.length > 0);
  assert.equal(await A.awaitingFeedback(), own.length);
  const before = await B.awaitingFeedback();
  await db.prepare("UPDATE meetings SET qualification = 'qualified', attendance = 'attended' WHERE client_id = ?").bind(a).run();
  assert.equal(await A.awaitingFeedback(), 0);
  assert.equal(await B.awaitingFeedback(), before);
});

test("the campaign filter applies to calls, meetings and verdicts, and B's campaign gives A nothing", async () => {
  const { A, B } = await setup();
  const all = { from: "2000-01-01T00:00:00Z", to: "2100-01-01T00:00:00Z" };
  const recent = daysRange(addDays(localDate(new Date()), -90), localDate(new Date()));
  const month = monthRange(currentMonth());
  const total = await A.phoneTotals(all);
  for (const t of await A.campaignTargets()) {
    const phone = await A.phoneTotals(all, t.id);
    assert.ok(phone.calls > 0 && phone.calls < total.calls);
    const inRange = await A.phoneTotals(recent, t.id);
    assert.equal((await A.callsPerDay(recent, t.id)).reduce((s, d) => s + d.calls, 0), inRange.calls);
    const [row] = await A.monthlyTotals([currentMonth()], t.id);
    const p = await A.phoneTotals(month, t.id);
    assert.deepEqual([row.calls, row.answered, row.meetings, row.emailRequests], [p.calls, p.answered, p.meetings, p.emailRequests]);
    assert.ok((await A.meetingVerdicts(all, t.id)).held <= (await A.meetingVerdicts(all)).held);
  }
  const other = (await B.campaigns())[0].id;
  assert.deepEqual(await A.phoneTotals(all, other), { calls: 0, answered: 0, meetings: 0, emailRequests: 0 });
  assert.equal((await A.meetingVerdicts(all, other)).held, 0);
  assert.equal((await A.callsPerDay(recent, other)).reduce((s, d) => s + d.calls, 0), 0);
  const [row] = await A.monthlyTotals([currentMonth()], other);
  assert.deepEqual([row.calls, row.meetings, row.emailRequests], [0, 0, 0]);
});

test("campaigns() returns only the user's own Lemlist campaigns", async () => {
  const { A, B } = await setup();
  const mine = await A.campaigns();
  assert.equal(mine.length, 2);
  for (const c of await B.campaigns()) assert.ok(!mine.some((m) => m.id === c.id));
});

test("campaignTargets() lists every own campaign with its own email numbers only", async () => {
  const { db, a, A, B } = await setup();
  const mine = await A.campaignTargets();
  assert.equal(mine.length, 2);
  const theirs = await B.campaignTargets();
  assert.ok(theirs.length > 0);
  for (const t of theirs) assert.ok(!mine.some((m) => m.id === t.id));
  const ownSent = (await db.prepare("SELECT count(*) AS n FROM email_events WHERE client_id = ? AND type = 'sent' AND campaign_id IS NOT NULL").bind(a).first<{ n: number }>())!.n;
  assert.equal(mine.reduce((s, c) => s + c.sent, 0), ownSent);
  const ownProspects = (await db.prepare("SELECT count(*) AS n FROM prospects WHERE client_id = ?").bind(a).first<{ n: number }>())!.n;
  for (const c of mine) {
    assert.equal(c.fromLemlist, false, "no Lemlist stats read yet: counted from the activity");
    assert.ok(c.leads > 0 && c.leads <= ownProspects);
    for (const k of ["contacted", "opened", "interacted", "replied", "interested", "notInterested", "unsubscribed"] as const) assert.ok(c[k] <= c.leads, k);
  }
  assert.equal(mine[0].status, "running", "running campaigns come first");
});

test("campaignTargets() keeps ended and archived campaigns, even with no email activity", async () => {
  const { db, a, A } = await setup();
  await db
    .prepare("INSERT INTO lemlist_campaigns (client_id, id, name, status, updated_at) VALUES (?1, 'old-1', 'Ancienne', 'ended', ?2), (?1, 'old-2', 'Archivée', 'archived', ?2)")
    .bind(a, new Date().toISOString())
    .run();
  const mine = await A.campaignTargets();
  assert.equal(mine.length, 4);
  assert.deepEqual(mine.slice(-2).map((c) => [c.id, c.sent]), [["old-1", 0], ["old-2", 0]]);
});

test("campaignTargets() shows Lemlist's own numbers once read, leads not contacted yet included", async () => {
  const { db, a, A } = await setup();
  const [first] = await A.campaignTargets();
  await db
    .prepare(
      `UPDATE lemlist_campaigns SET leads_total = 238, leads_reached = 0, leads_opened = 0, leads_interacted = 0, leads_answered = 0,
         leads_interested = 0, leads_not_interested = 0, leads_unsubscribed = 0, messages_sent = 0, messages_bounced = 0, stats_at = ?3
       WHERE client_id = ?1 AND id = ?2`,
    )
    .bind(a, first.id, new Date().toISOString())
    .run();
  const t = (await A.campaignTargets()).find((c) => c.id === first.id)!;
  assert.equal(t.fromLemlist, true);
  assert.deepEqual([t.leads, t.contacted, t.sent, t.opened], [238, 0, 0, 0]);
});

test("prospects(), prospectCounts() and prospect(id) never show another client's prospects", async () => {
  const { A, B } = await setup();
  const mine = await A.prospects({ page: 1 });
  const theirs = await B.prospects({ page: 1 });
  assert.equal(mine.total, 64);
  for (const id of ids(theirs.rows)) assert.ok(!ids(mine.rows).has(id));
  assert.equal((await A.prospectCounts()).tous, 64);
  assert.equal((await A.prospect(mine.rows[0].id))?.id, mine.rows[0].id);
  assert.equal(await A.prospect(theirs.rows[0].id), null, "URL tampering");
  // Searching for B's prospect by name from A finds nothing of B's.
  const name = theirs.rows[0].email!;
  assert.ok((await A.prospects({ search: name })).rows.every((p) => !ids(theirs.rows).has(p.id)));
  // Meetings of B's prospect are not reachable through A.
  const bMeeting = (await B.meetings({ when: "all" }))[0];
  assert.deepEqual(await A.meetings({ prospectId: bMeeting.prospect_id, when: "all" }), []);
});
