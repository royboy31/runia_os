// Meetings, À traiter, leaderboard, billable count and time handling. Fictitious data only.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createTestDb } from "./d1-shim.ts";
import { createClient, inviteUser } from "../src/lib/admin.ts";
import { seedDemo, clearDemo } from "../src/lib/demo.ts";
import {
  addMeetingByHand,
  attributeCall,
  confirmMeeting,
  dismissProspect,
  isBillable,
  listMeetings,
  listToTriage,
  listUnattributedCalls,
  MeetingError,
  setMeetingFeedback,
  updateMeetingSchedule,
} from "../src/lib/meetings.ts";
import { clientsOverview, setterStats, POINTS_PER_MEETING } from "../src/lib/team.ts";
import { localDate, monthRange, zonedToUtc, currentMonth, tomorrowRange, periodRange, lastMonths } from "../src/lib/time.ts";

async function setup() {
  const db = createTestDb();
  const a = await createClient(db, { name: "Client A" });
  const { userId: setter } = await inviteUser(db, { email: "setter@runia.test", name: "Setter", role: "setter" });
  const summary = await seedDemo(db, a);
  return { db, a, setter, summary };
}

test("time zones: Brussels winter/summer offsets and month boundaries", () => {
  assert.equal(zonedToUtc("2026-12-15", "14:30"), "2026-12-15T13:30:00.000Z");
  assert.equal(zonedToUtc("2026-07-15", "14:30"), "2026-07-15T12:30:00.000Z");
  assert.equal(zonedToUtc("2026-12-15", "14:30", "Europe/London"), "2026-12-15T14:30:00.000Z");
  assert.deepEqual(monthRange("2026-12"), { from: "2026-11-30T23:00:00.000Z", to: "2026-12-31T23:00:00.000Z" });
  assert.deepEqual(lastMonths(3, new Date("2026-01-10T12:00:00Z")), ["2026-01", "2025-12", "2025-11"]);
  const w = periodRange("week", new Date("2026-12-10T12:00:00Z")); // a Thursday
  assert.equal(w.from, "2026-12-06T23:00:00.000Z"); // Monday 7 Dec, 00:00 Brussels
  assert.throws(() => zonedToUtc("15/12/2026", "14:30"));
});

test("demo data covers every screen and can be removed", async () => {
  const { db, a, summary } = await setup();
  assert.ok(summary.meetings >= 10 && summary.calls > 100 && summary.followUps > 0 && summary.emailEvents > 50);
  assert.ok((await listToTriage(db)).length > 0, "some interested leads to triage");
  assert.ok((await listUnattributedCalls(db)).length > 0, "some calls to attribute");
  assert.ok((await listMeetings(db, { range: tomorrowRange() })).length >= 1, "meetings tomorrow");
  await clearDemo(db, a);
  for (const t of ["prospects", "email_events", "calls", "meetings", "follow_ups"]) {
    assert.equal((await db.prepare(`SELECT count(*) AS n FROM ${t}`).first<{ n: number }>())!.n, 0, t);
  }
});

test("client feedback: 'pas qualifié' needs a reason, attendance only once the meeting is past", async () => {
  const { db, a } = await setup();
  const past = (await listMeetings(db, { clientId: a, when: "past" })).find((m) => m.status !== "cancelled")!;
  const upcoming = (await listMeetings(db, { clientId: a, when: "upcoming" }))[0];
  await assert.rejects(() => setMeetingFeedback(db, a, past.id, { qualification: "not_qualified", reason: "  ", attendance: "", note: "" }), MeetingError);
  await assert.rejects(() => setMeetingFeedback(db, a, upcoming.id, { qualification: "", reason: "", attendance: "no_show", note: "" }), /passé/);
  await setMeetingFeedback(db, a, past.id, { qualification: "qualified", reason: "ignored", attendance: "attended", note: " Super " });
  const m = (await listMeetings(db, { clientId: a, when: "all" })).find((x) => x.id === past.id)!;
  assert.equal(m.qualification_reason, null);
  assert.equal(m.client_note, "Super");
  assert.ok(isBillable(m));
  // Unknown attendance is not a no-show, and not billable.
  await setMeetingFeedback(db, a, past.id, { qualification: "qualified", reason: "", attendance: "", note: "" });
  const m2 = (await listMeetings(db, { clientId: a, when: "all" })).find((x) => x.id === past.id)!;
  assert.equal(m2.attendance, null);
  assert.ok(!isBillable(m2));
});

test("the database refuses 'pas qualifié' without a reason even outside the app", async () => {
  const { db, a } = await setup();
  const m = (await listMeetings(db, { clientId: a, when: "past" }))[0];
  await assert.rejects(() => db.prepare("UPDATE meetings SET qualification = 'not_qualified', qualification_reason = NULL WHERE id = ?").bind(m.id).run(), /CHECK/);
});

test("À traiter: confirming a meeting removes the lead, a second confirmation is refused", async () => {
  const { db, a, setter } = await setup();
  const before = await listToTriage(db);
  const lead = before[0];
  const input = { prospectId: lead.prospect_id, date: "2027-01-12", time: "10:30", timezone: "Europe/Brussels" };
  const id = await confirmMeeting(db, setter, input);
  await assert.rejects(() => confirmMeeting(db, setter, input), /déjà/);
  const after = await listToTriage(db);
  assert.equal(after.length, before.length - 1);
  const m = (await listMeetings(db, { clientId: a, when: "all" })).find((x) => x.id === id)!;
  assert.equal(m.meeting_at, "2027-01-12T09:30:00.000Z");
  assert.equal(m.setter_user_id, setter);
  assert.equal(m.client_id, a, "client comes from the prospect, not from the form");
  // Cancelling the meeting puts the lead back in the queue; dismissing takes it out.
  await updateMeetingSchedule(db, id, { status: "cancelled" });
  assert.equal((await listToTriage(db)).length, before.length);
  await dismissProspect(db, lead.prospect_id);
  assert.equal((await listToTriage(db)).length, before.length - 1);
  await assert.rejects(() => confirmMeeting(db, setter, { ...input, timezone: "Mars/Olympus" }), /Fuseau/);
});

test("an admin adds a meeting by hand: found by email in that client only, marked, counted, never twice", async () => {
  const { db, a, setter } = await setup();
  const b = await createClient(db, { name: "Client B" });
  const { userId: admin } = await inviteUser(db, { email: "admin@runia.test", name: "Admin Runia", role: "admin" });
  await db.prepare("INSERT INTO prospects (id, client_id, source, first_name, email) VALUES ('pa', ?, 'lemlist', 'Alice', 'alice@exemple.test')").bind(a).run();
  const input = { clientId: a, email: " Alice@Exemple.test ", date: "2027-01-12", time: "10:30", timezone: "Europe/Brussels", setterUserId: setter, bookedOn: "2026-12-10", note: "Réponse au mail" };

  await assert.rejects(addMeetingByHand(db, admin, { ...input, clientId: b }), MeetingError, "another client's prospect is never used");
  await assert.rejects(addMeetingByHand(db, admin, { ...input, email: "inconnu@exemple.test" }), MeetingError);
  await assert.rejects(addMeetingByHand(db, admin, { ...input, setterUserId: admin }), MeetingError, "only a setter can be credited");
  await assert.rejects(addMeetingByHand(db, admin, { ...input, bookedOn: "2999-01-01" }), MeetingError);

  const id = await addMeetingByHand(db, admin, input);
  const m = (await listMeetings(db, { clientId: a, prospectId: "pa", when: "all" }))[0];
  assert.equal(m.id, id);
  assert.equal(m.meeting_at, "2027-01-12T09:30:00.000Z");
  assert.equal(m.call_at, "2026-12-10T11:00:00.000Z");
  assert.equal(m.setter_user_id, setter);
  assert.equal(m.added_by_name, "Admin Runia");
  assert.equal(m.call_summary, "Réponse au mail");
  await assert.rejects(addMeetingByHand(db, admin, input), /déjà enregistré/);
  // Booked today (the form's default) is accepted at any hour, and never dated after now.
  const before = new Date().toISOString();
  await addMeetingByHand(db, admin, { ...input, date: "2027-01-13", bookedOn: localDate(new Date(), "Europe/Brussels") });
  const today = (await listMeetings(db, { clientId: a, prospectId: "pa", when: "all" })).find((x) => x.meeting_at.startsWith("2027-01-13"))!;
  assert.ok(today.call_at! <= new Date().toISOString() && today.call_at!.slice(0, 10) >= before.slice(0, 9));
  assert.equal((await listMeetings(db, { clientId: b, when: "all" })).length, 0);
});

test("moving a meeting keeps its time zone", async () => {
  const { db, a } = await setup();
  const m = (await listMeetings(db, { clientId: a, when: "upcoming" }))[0];
  await updateMeetingSchedule(db, m.id, { status: "moved", date: "2027-02-01", time: "09:00" });
  const moved = (await listMeetings(db, { clientId: a, when: "all" })).find((x) => x.id === m.id)!;
  assert.equal(moved.status, "moved");
  assert.equal(moved.meeting_at, "2027-02-01T08:00:00.000Z");
});

test("leaderboard: points per meeting, sorted, cancelled meetings left out", async () => {
  const { db } = await setup();
  const range = { from: "2000-01-01T00:00:00Z", to: "2100-01-01T00:00:00Z" };
  const rows = await setterStats(db, range);
  const demo = rows.filter((r) => r.name.includes("démo"));
  assert.equal(demo.length, 3);
  for (const r of rows) assert.equal(r.points, r.meetings * POINTS_PER_MEETING);
  for (let i = 1; i < rows.length; i++) assert.ok(rows[i - 1].points >= rows[i].points);
  const total = rows.reduce((s, r) => s + r.meetings, 0);
  const notCancelled = (await db.prepare("SELECT count(*) AS n FROM meetings WHERE status <> 'cancelled'").first<{ n: number }>())!.n;
  assert.equal(total, notCancelled);
});

test("leaderboard: the admin's points rule (per meeting + bonus when qualified and attended)", async () => {
  const { getPointsRule, setPointsRule } = await import("../src/lib/team.ts");
  const { db } = await setup();
  const range = { from: "2000-01-01T00:00:00Z", to: "2100-01-01T00:00:00Z" };
  assert.deepEqual(await getPointsRule(db), { perMeeting: 10, perBillable: 0 }); // default until an admin sets it
  assert.deepEqual(await setPointsRule(db, { perMeeting: 5, perBillable: 20 }), { perMeeting: 5, perBillable: 20 });
  assert.deepEqual(await getPointsRule(db), { perMeeting: 5, perBillable: 20 });
  const rows = await setterStats(db, range);
  for (const r of rows) assert.equal(r.points, r.meetings * 5 + r.qualified_attended * 20);
  assert.ok(rows.some((r) => r.qualified_attended > 0));
  for (let i = 1; i < rows.length; i++) assert.ok(rows[i - 1].points >= rows[i].points);
  // Out-of-range values are clamped, never negative.
  assert.deepEqual(await setPointsRule(db, { perMeeting: -3, perBillable: Number.NaN }), { perMeeting: 0, perBillable: 0 });
});

test("billable = qualified AND attended, per client and month", async () => {
  const { db, a } = await setup();
  const range = { from: "2000-01-01T00:00:00Z", to: "2100-01-01T00:00:00Z" };
  const row = (await clientsOverview(db, range, new Date().toISOString())).find((c) => c.id === a)!;
  const all = await listMeetings(db, { clientId: a, when: "all" });
  assert.equal(row.billable, all.filter(isBillable).length);
  assert.equal(row.no_shows, all.filter((m) => m.status !== "cancelled" && m.attendance === "no_show").length);
  assert.ok(row.billable > 0 && row.to_qualify > 0);
  assert.ok((await clientsOverview(db, monthRange(currentMonth()), new Date().toISOString())).length === 1);
});

test("an unattributed call is attributed once, then shows for that client", async () => {
  const { db, a } = await setup();
  const call = (await listUnattributedCalls(db))[0];
  await attributeCall(db, call.id, a);
  await assert.rejects(() => attributeCall(db, call.id, a), /déjà/);
  const other = (await listUnattributedCalls(db))[0];
  await assert.rejects(() => attributeCall(db, other.id, "no-such-client"), /introuvable/);
  assert.equal((await db.prepare("SELECT client_id FROM calls WHERE id = ?").bind(call.id).first<{ client_id: string }>())!.client_id, a);
});

test("demo data never puts a call or an email in the future", async () => {
  const { db } = await setup();
  const now = new Date().toISOString();
  for (const sql of ["SELECT max(called_at) AS m FROM calls", "SELECT max(occurred_at) AS m FROM email_events", "SELECT max(call_at) AS m FROM meetings", "SELECT max(created_at) AS m FROM follow_ups"]) {
    assert.ok((await db.prepare(sql).first<{ m: string }>())!.m <= now, sql);
  }
});

test("meeting stage: one per meeting, for the setter's status summary", async () => {
  const { meetingStage } = await import("../src/lib/meetings.ts");
  const now = "2026-12-18T12:00:00.000Z";
  const past = "2026-12-10T09:00:00.000Z";
  const future = "2026-12-20T09:00:00.000Z";
  const m = (o: Record<string, unknown>) => ({ status: "active", meeting_at: past, qualification: null, attendance: null, ...o }) as never;
  assert.equal(meetingStage(m({ status: "cancelled", meeting_at: future }), now), "cancelled");
  assert.equal(meetingStage(m({ meeting_at: future }), now), "upcoming");
  assert.equal(meetingStage(m({ status: "moved", meeting_at: future, qualification: "qualified" }), now), "upcoming");
  assert.equal(meetingStage(m({}), now), "awaiting");
  assert.equal(meetingStage(m({ qualification: "qualified" }), now), "awaiting", "attendance still unknown");
  assert.equal(meetingStage(m({ qualification: "qualified", attendance: "attended" }), now), "billable");
  assert.equal(meetingStage(m({ qualification: "not_qualified", attendance: "attended" }), now), "not_qualified");
  assert.equal(meetingStage(m({ qualification: "qualified", attendance: "no_show" }), now), "no_show");
  assert.equal(meetingStage(m({ attendance: "no_show" }), now), "no_show");
});

test("calendar grid: whole weeks, Monday first, covering the month", async () => {
  const { calendarWeeks, addMonths } = await import("../src/lib/time.ts");
  const dec = calendarWeeks("2026-12"); // 1 Dec 2026 is a Tuesday
  assert.equal(dec[0][0], "2026-11-30");
  assert.equal(dec[0][1], "2026-12-01");
  assert.ok(dec.every((w) => w.length === 7));
  assert.equal(dec.at(-1)!.at(-1), "2027-01-03");
  assert.equal(dec.length, 5);
  const feb = calendarWeeks("2027-02"); // 1 Feb 2027 is a Monday, 28 days
  assert.equal(feb[0][0], "2027-02-01");
  assert.equal(feb.length, 4);
  assert.equal(addMonths("2026-12", 1), "2027-01");
  assert.equal(addMonths("2027-01", -1), "2026-12");
  assert.throws(() => calendarWeeks("2026-13-01"));
});

test("tile detail filters match how the dashboard tiles count", async () => {
  const { filterMeetings, isMeetingFilter } = await import("../src/lib/meetings.ts");
  const { monthRange } = await import("../src/lib/time.ts");
  const row = (o: Record<string, unknown>) => ({ status: "active", qualification: null, attendance: null, meeting_at: "2026-12-10T10:00:00Z", booked_at: "2026-12-01T10:00:00Z", ...o }) as never;
  const rows = [
    row({ qualification: "qualified", attendance: "attended" }),
    row({ qualification: "not_qualified", attendance: "no_show" }),
    row({ status: "cancelled", qualification: "qualified" }),
    row({ meeting_at: "2026-11-20T10:00:00Z", booked_at: "2026-11-02T10:00:00Z", qualification: "qualified" }),
    row({}),
  ];
  const dec = monthRange("2026-12");
  assert.equal(filterMeetings(rows, { filter: "qualifies", meetingRange: dec }).length, 1);
  assert.equal(filterMeetings(rows, { filter: "qualifies" }).length, 2); // never the cancelled one
  assert.equal(filterMeetings(rows, { filter: "no-show", meetingRange: dec }).length, 1);
  assert.equal(filterMeetings(rows, { filter: "sans-avis", meetingRange: dec }).length, 1);
  assert.equal(filterMeetings(rows, { filter: "tenus", meetingRange: dec }).length, 3, "the tile « Rendez-vous passés »: no cancelled meeting");
  assert.equal(filterMeetings(rows, { meetingRange: dec }).filter((m) => m.status === "cancelled").length, 1, "the month filter alone keeps the cancelled meeting");
  assert.equal(filterMeetings(rows, { bookedRange: monthRange("2026-11") }).length, 1);
  assert.equal(filterMeetings(rows, {}).length, 5); // no filter: everything, as before
  assert.ok(isMeetingFilter("honores") && !isMeetingFilter("x"));
});
