// Guillaume's feedback of 24/12/2026: custom periods, the setter's note, a setter correcting their own meeting,
// the confirmation call, « Mes rappels » and sortable prospects. Fictitious data only.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createTestDb } from "./d1-shim.ts";
import { createClient, inviteUser } from "../src/lib/admin.ts";
import { seedDemo } from "../src/lib/demo.ts";
import {
  confirmMeeting,
  correctOwnMeeting,
  filterFollowUps,
  type FollowUpRow,
  listMeetings,
  listSetterCallbacks,
  listToTriage,
  MeetingError,
  setConfirmation,
  setMeetingFeedback,
  updateMeetingSchedule,
} from "../src/lib/meetings.ts";
import { listProspects, parseSort } from "../src/lib/prospects.ts";
import { meetingVerdicts, pct } from "../src/lib/reporting.ts";
import { normalizeTask } from "../src/lib/flunter-sync.ts";
import { customRange, frPeriod, zonedToUtc } from "../src/lib/time.ts";

async function setup() {
  const db = createTestDb();
  const a = await createClient(db, { name: "Client A" });
  const { userId: setter } = await inviteUser(db, { email: "setter@runia.test", name: "Setter", role: "setter" });
  const { userId: other } = await inviteUser(db, { email: "autre@runia.test", name: "Autre", role: "setter" });
  await seedDemo(db, a);
  return { db, a, setter, other };
}

test("custom period: both days included, Brussels time, bad input refused, wrong order swapped", () => {
  const r = customRange("2026-12-01", "2026-12-15")!;
  assert.equal(r.from, "2026-11-30T23:00:00.000Z");
  assert.equal(r.to, "2026-12-15T23:00:00.000Z"); // 16 Dec 00:00 Brussels: the 15th is included
  assert.deepEqual(customRange("2026-12-15", "2026-12-01"), r);
  assert.equal(customRange("2026-12-01", ""), null);
  assert.equal(customRange(null, null), null);
  assert.equal(customRange("2026-02-31", "2026-03-01"), null, "not a real date");
  assert.throws(() => zonedToUtc("2027-02-31", "15:00"), /invalide/, "31 February is refused, not moved to 3 March");
  assert.throws(() => zonedToUtc("2027-02-10", "25:99"), /invalide/);
  assert.equal(zonedToUtc("2028-02-29", "23:59"), "2028-02-29T22:59:00.000Z", "a real leap day passes");
  assert.equal(customRange("01/12/2026", "15/12/2026"), null);
  assert.equal(customRange("2020-01-01", "2026-12-01")!.toDate, "2020-12-31", "cut to 366 days");
  assert.equal(frPeriod("2026-12-01", "2026-12-15"), "du 01/12/2026 au 15/12/2026");
  assert.equal(frPeriod("2026-12-01", "2026-12-01"), "le 01/12/2026");
});

test("confirming a meeting: Brussels time without a time zone field, and an optional note for the client", async () => {
  const { db, a, setter } = await setup();
  const lead = (await listToTriage(db))[0];
  const id = await confirmMeeting(db, setter, { prospectId: lead.prospect_id, date: "2027-01-12", time: "10:30", note: "  Veut parler du budget  " });
  const m = (await listMeetings(db, { clientId: a, when: "all" })).find((x) => x.id === id)!;
  assert.equal(m.meeting_at, "2027-01-12T09:30:00.000Z");
  assert.equal(m.timezone, "Europe/Brussels");
  assert.equal(m.setter_note, "Veut parler du budget");
  // No note: stays empty, never an empty string.
  const lead2 = (await listToTriage(db))[0];
  const id2 = await confirmMeeting(db, setter, { prospectId: lead2.prospect_id, date: "2027-01-13", time: "11:00", note: "   " });
  assert.equal((await listMeetings(db, { clientId: a, when: "all" })).find((x) => x.id === id2)!.setter_note, null);
});

test("a setter corrects only their own meeting, and not once the client gave its verdict", async () => {
  const { db, a, setter, other } = await setup();
  const lead = (await listToTriage(db))[0];
  const id = await confirmMeeting(db, setter, { prospectId: lead.prospect_id, date: "2027-01-12", time: "10:30" });
  const get = async () => (await listMeetings(db, { clientId: a, when: "all" })).find((x) => x.id === id)!;

  await assert.rejects(correctOwnMeeting(db, other, id, { action: "fix", date: "2027-01-14", time: "09:00" }), /introuvable/, "another setter's meeting");
  await assert.rejects(correctOwnMeeting(db, setter, id, { action: "fix", date: "", time: "" }), MeetingError);
  await assert.rejects(correctOwnMeeting(db, setter, id, { action: "delete" }), /invalide/);

  // A wrong date: fixed, the status stays « Confirmé ».
  await setConfirmation(db, id, "confirmed");
  await correctOwnMeeting(db, setter, id, { action: "fix", date: "2027-01-14", time: "09:00" });
  let m = await get();
  assert.equal(m.meeting_at, "2027-01-14T08:00:00.000Z");
  assert.equal(m.status, "active");
  assert.equal(m.confirmation, null, "a new date needs a new confirmation call");
  // Moved by the prospect, then cancelled, then restored.
  await correctOwnMeeting(db, setter, id, { action: "moved", date: "2027-01-20", time: "15:00" });
  assert.equal((await get()).status, "moved");
  await correctOwnMeeting(db, setter, id, { action: "cancelled" });
  assert.equal((await get()).status, "cancelled");
  await correctOwnMeeting(db, setter, id, { action: "active" });
  assert.equal((await get()).status, "active");

  // Once the client has spoken, the setter can no longer change it.
  await db.prepare("UPDATE meetings SET meeting_at = '2026-12-01T09:00:00.000Z' WHERE id = ?").bind(id).run();
  await setMeetingFeedback(db, a, id, { qualification: "not_qualified", reason: "Pas de budget", attendance: "attended", note: "" });
  await assert.rejects(correctOwnMeeting(db, setter, id, { action: "cancelled" }), /avis/);
  m = await get();
  assert.equal(m.status, "active");
  assert.equal(m.qualification_reason, "Pas de budget");
});

test("confirmation call: three results, cleared on demand or when the meeting moves, never on a cancelled meeting", async () => {
  const { db, a } = await setup();
  const m = (await listMeetings(db, { clientId: a, when: "upcoming" }))[0];
  const get = async () => (await listMeetings(db, { clientId: a, when: "all" })).find((x) => x.id === m.id)!;
  for (const v of ["confirmed", "unreachable", "to_move"]) {
    await setConfirmation(db, m.id, v);
    assert.equal((await get()).confirmation, v);
    assert.ok((await get()).confirmation_at);
  }
  await assert.rejects(setConfirmation(db, m.id, "maybe"), /invalide/);
  await setConfirmation(db, m.id, "");
  assert.equal((await get()).confirmation, null);
  assert.equal((await get()).confirmation_at, null);
  await setConfirmation(db, m.id, "confirmed");
  await updateMeetingSchedule(db, m.id, { status: "moved", date: "2027-03-01", time: "09:00" });
  assert.equal((await get()).confirmation, null);
  await updateMeetingSchedule(db, m.id, { status: "cancelled" });
  await assert.rejects(setConfirmation(db, m.id, "confirmed"), /annulé/);
  await assert.rejects(setConfirmation(db, "no-such-meeting", "confirmed"), MeetingError);
});

test("« Mes rappels »: only the callbacks assigned to the setter's Flunter user, soonest first", async () => {
  const { db, a, setter, other } = await setup();
  assert.equal(normalizeTask({ uuid: "t1", status: 1, title: "Rappeler", contact: {}, user: { uuid: "fl-u1" } })!.user, "fl-u1");
  assert.equal(normalizeTask({ uuid: "t1", status: 1, title: "Rappeler", contact: {} })!.user, null);

  await db.prepare("UPDATE setters SET flunter_user_id = 'fl-u1' WHERE user_id = ?").bind(setter).run();
  await db.prepare("UPDATE setters SET flunter_user_id = 'fl-u2' WHERE user_id = ?").bind(other).run();
  const p = (await db.prepare("SELECT id FROM prospects WHERE client_id = ? LIMIT 1").bind(a).first<{ id: string }>())!.id;
  const add = (id: string, due: string | null, user: string | null) =>
    db
      .prepare("INSERT INTO follow_ups (id, client_id, prospect_id, kind, source, external_id, due_date, reason, flunter_user_id) VALUES (?, ?, ?, 'callback', 'flunter', ?, ?, 'Rappeler', ?)")
      .bind(id, a, p, id, due, user)
      .run();
  await add("f1", "2027-02-10", "fl-u1");
  await add("f2", "2027-01-05", "fl-u1");
  await add("f3", null, "fl-u1");
  await add("f4", "2027-01-01", "fl-u2");
  await add("f5", "2027-01-01", null);

  assert.deepEqual((await listSetterCallbacks(db, setter)).map((c) => c.id), ["f2", "f1", "f3"]);
  assert.deepEqual((await listSetterCallbacks(db, other)).map((c) => c.id), ["f4"]);
  // A setter without a Flunter link sees nothing (never the unassigned ones).
  await db.prepare("UPDATE setters SET flunter_user_id = NULL WHERE user_id = ?").bind(other).run();
  assert.equal((await listSetterCallbacks(db, other)).length, 0);
  // An archived client's callbacks leave the list.
  await db.prepare("UPDATE clients SET status = 'archived' WHERE id = ?").bind(a).run();
  assert.equal((await listSetterCallbacks(db, setter)).length, 0);
});

test("prospects: sortable columns, only known columns and directions", async () => {
  const { db, a } = await setup();
  const names = async (q: Parameters<typeof listProspects>[2]) => (await listProspects(db, a, q)).rows;
  const byCalls = await names({ sort: "appels", dir: "desc" });
  for (let i = 1; i < byCalls.length; i++) assert.ok(byCalls[i - 1].calls >= byCalls[i].calls);
  const byCallsAsc = await names({ sort: "appels", dir: "asc" });
  for (let i = 1; i < byCallsAsc.length; i++) assert.ok(byCallsAsc[i - 1].calls <= byCallsAsc[i].calls);
  const byCompany = (await names({ sort: "entreprise", dir: "asc" })).map((r) => r.company).filter(Boolean) as string[];
  for (let i = 1; i < byCompany.length; i++) assert.ok(byCompany[i - 1].toLowerCase() <= byCompany[i].toLowerCase());
  // The same people, whatever the order.
  assert.equal((await listProspects(db, a, { sort: "contact" })).total, (await listProspects(db, a)).total);
  // Accents: « Élise » and « École » sort with the E, not after the Z.
  const fr = (x: string, y: string) => x.localeCompare(y, "fr", { sensitivity: "base" });
  const lastNames = (await names({ sort: "contact", dir: "asc" })).map((r) => r.last_name || r.first_name || "");
  for (let i = 1; i < lastNames.length; i++) assert.ok(fr(lastNames[i - 1], lastNames[i]) <= 0, `${lastNames[i - 1]} before ${lastNames[i]}`);
  await db.prepare("UPDATE prospects SET company = 'École du Nord' WHERE id = (SELECT id FROM prospects WHERE client_id = ? ORDER BY id LIMIT 1)").bind(a).run();
  await db.prepare("UPDATE prospects SET company = 'Fabrique SA' WHERE id = (SELECT id FROM prospects WHERE client_id = ? ORDER BY id LIMIT 1 OFFSET 1)").bind(a).run();
  const companies = (await names({ sort: "entreprise", dir: "asc" })).map((r) => r.company).filter(Boolean) as string[];
  assert.ok(companies.indexOf("École du Nord") < companies.indexOf("Fabrique SA"), "É sorts with the E, before F");
  for (let i = 1; i < companies.length; i++) assert.ok(fr(companies[i - 1], companies[i]) <= 0, `${companies[i - 1]} before ${companies[i]}`);

  assert.deepEqual(parseSort(new URLSearchParams("tri=appels")), { sort: "appels", dir: "desc" });
  assert.deepEqual(parseSort(new URLSearchParams("tri=contact")), { sort: "contact", dir: "asc" });
  assert.deepEqual(parseSort(new URLSearchParams("tri=contact&ordre=desc")), { sort: "contact", dir: "desc" });
  assert.deepEqual(parseSort(new URLSearchParams("tri=id; DROP TABLE prospects&ordre=x")), {});
  assert.deepEqual(parseSort(new URLSearchParams("tri=appels&ordre=sideways")), { sort: "appels", dir: "desc" });
});

test("rates « Honorés » and « No-show » count only the meetings where the client told us who came", async () => {
  const { db, a } = await setup();
  const range = { from: "2000-01-01T00:00:00.000Z", to: "2100-01-01T00:00:00.000Z" };
  const now = new Date("2099-01-01T00:00:00Z");
  const { results } = await db.prepare("SELECT id FROM meetings WHERE client_id = ? AND status <> 'cancelled' ORDER BY id").bind(a).all<{ id: string }>();
  assert.ok(results.length >= 5, "the demo data has at least five meetings");
  await db.prepare("UPDATE meetings SET attendance = NULL WHERE client_id = ?").bind(a).run();
  const set = (id: string, v: string) => db.prepare("UPDATE meetings SET attendance = ? WHERE id = ?").bind(v, id).run();
  await set(results[0].id, "attended");
  await set(results[1].id, "attended");
  await set(results[2].id, "attended");
  await set(results[3].id, "no_show");
  const v = await meetingVerdicts(db, a, range, undefined, now);
  assert.equal(v.held, results.length);
  assert.equal(v.attended, 3);
  assert.equal(v.noShow, 1);
  // The page divides by attended + noShow: 3 of 4 and 1 of 4, whatever the number of meetings still without an answer.
  assert.equal(pct(v.attended, v.attended + v.noShow), "75 %");
  assert.equal(pct(v.noShow, v.attended + v.noShow), "25 %");
  assert.equal(pct(0, 0), "—", "no answer yet: no rate, not 0 %");
});

test("follow-up lists: the CSV export gets the same search and date filter as the page", () => {
  const row = (over: Partial<FollowUpRow>): FollowUpRow => ({
    id: "f", kind: "callback", due_date: null, reason: null, created_at: "2026-12-10T09:00:00.000Z",
    first_name: null, last_name: null, company: null, email: null, phone: null, prospect_id: "p", ...over,
  });
  const all = [
    row({ id: "1", first_name: "Élodie", company: "Atelier Nord", due_date: "2026-12-05" }),
    row({ id: "2", first_name: "Marc", company: "Boulangerie Sud", due_date: "2026-12-20" }),
    row({ id: "3", first_name: "Zoé", company: "Atelier Est", due_date: null }),
  ];
  const ids = (q: string) => filterFollowUps(all, "callback", new URLSearchParams(q)).rows.map((r) => r.id);
  assert.deepEqual(ids(""), ["1", "2", "3"]);
  assert.deepEqual(ids("q=atelier"), ["1", "3"]);
  assert.deepEqual(ids("q=elodie"), ["1"], "accents ignored");
  assert.deepEqual(ids("du=2026-12-01&au=2026-12-10"), ["1"], "a row without a date is outside any period");
  assert.deepEqual(ids("q=atelier&du=2026-12-15&au=2026-12-31"), []);
  const f = filterFollowUps(all, "callback", new URLSearchParams("q= Atelier &du=2026-12-10&au=2026-12-01"));
  assert.equal(f.query, "q=Atelier&du=2026-12-01&au=2026-12-10", "the export link carries the cleaned filter");
  assert.equal(filterFollowUps(all, "callback", new URLSearchParams("")).query, "");
  // « Demandes de mail » filters on the day the request was noted.
  assert.deepEqual(filterFollowUps(all, "email_request", new URLSearchParams("du=2026-12-10&au=2026-12-10")).rows.length, 3);
});

test("the client sees only « Confirmé » of the confirmation call, and only on a meeting still to come", async () => {
  const { callConfirmed } = await import("../src/lib/labels.ts");
  const now = "2027-01-10T09:00:00.000Z";
  const m = { confirmation: "confirmed", status: "active", meeting_at: "2027-01-11T09:00:00.000Z" } as const;
  assert.equal(callConfirmed(m, now), true);
  assert.equal(callConfirmed({ ...m, status: "moved" }, now), true, "moved, then confirmed again on the new date");
  assert.equal(callConfirmed({ ...m, confirmation: "unreachable" }, now), false);
  assert.equal(callConfirmed({ ...m, confirmation: "to_move" }, now), false);
  assert.equal(callConfirmed({ ...m, confirmation: null }, now), false);
  assert.equal(callConfirmed({ ...m, status: "cancelled" }, now), false);
  assert.equal(callConfirmed({ ...m, meeting_at: "2027-01-09T09:00:00.000Z" }, now), false, "a past meeting shows the client's own verdict instead");
});
