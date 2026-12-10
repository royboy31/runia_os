// Brevo emails and the weekly client email. Fake data and a fake fetch only: nothing is sent.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createTestDb } from "./d1-shim.ts";
import { createClient, inviteUser } from "../src/lib/admin.ts";
import { seedDemo } from "../src/lib/demo.ts";
import { setPasswordWithToken } from "../src/lib/auth.ts";
import { accessMail, mailConfig, MailError, sendMail } from "../src/lib/mail.ts";
import { previousWeek, sendWeeklyEmails, weeklyMail, weeklyReport } from "../src/lib/weekly.ts";

const CFG = { apiKey: "test-key", from: "no-reply@runia.test", fromName: "Runia" };

function fakeFetch(status = 201) {
  const calls: { url: string; body: any; headers: Record<string, string> }[] = [];
  const fn = (async (url: string, init: RequestInit) => {
    calls.push({ url, body: JSON.parse(String(init.body)), headers: init.headers as Record<string, string> });
    return new Response("{}", { status });
  }) as unknown as typeof fetch;
  return { fn, calls };
}

test("email is off until both the key and the sender exist", () => {
  assert.equal(mailConfig({}), null);
  assert.equal(mailConfig({ BREVO_API_KEY: "k" }), null);
  assert.deepEqual(mailConfig({ BREVO_API_KEY: "k", MAIL_FROM: "a@b.test" }), { apiKey: "k", from: "a@b.test", fromName: "Runia" });
});

test("one Brevo call, one version per recipient, errors never show the key", async () => {
  const f = fakeFetch();
  await sendMail(CFG, [{ email: "a@x.test", name: "A" }, { email: "b@x.test", name: "B" }], accessMail({ name: "A", role: "client" }, "https://app.test/invitation/t", "invite"), f.fn);
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].url, "https://api.brevo.com/v3/smtp/email");
  assert.equal(f.calls[0].body.messageVersions.length, 2);
  assert.equal(f.calls[0].body.to, undefined);
  assert.ok(f.calls[0].body.htmlContent.includes("https://app.test/invitation/t"));
  const bad = fakeFetch(401);
  await assert.rejects(() => sendMail(CFG, [{ email: "a@x.test", name: "A" }], accessMail({ name: "A", role: "client" }, "u", "reset"), bad.fn), (e: Error) => e instanceof MailError && !e.message.includes("test-key"));
});

test("names are escaped in the HTML", () => {
  const m = accessMail({ name: "<script>x</script>", role: "setter" }, "https://app.test/r/t", "reset");
  assert.ok(!m.html.includes("<script>x"));
  assert.ok(m.html.includes("&lt;script&gt;"));
});

test("previousWeek is the Monday before this week (Brussels)", () => {
  assert.equal(previousWeek(new Date("2026-12-14T07:00:00Z")), "2026-12-07"); // Monday 8:00
  assert.equal(previousWeek(new Date("2026-12-13T22:30:00Z")), "2026-11-30"); // Sunday 23:30 Brussels: still the week of the 7th
  assert.equal(previousWeek(new Date("2026-12-13T23:30:00Z")), "2026-12-07"); // Monday 00:30 Brussels
});

test("weekly report counts only that client and the mail shows the numbers", async () => {
  const db = createTestDb();
  const a = await createClient(db, { name: "Client A" });
  const b = await createClient(db, { name: "Client B" });
  await seedDemo(db, a);
  await seedDemo(db, b);
  const now = new Date();
  const r = (await weeklyReport(db, a, now))!;
  const raw = await db
    .prepare("SELECT count(*) AS n FROM email_events WHERE client_id = ? AND type = 'sent' AND occurred_at >= ? AND occurred_at < ?")
    .bind(a, ...(await import("../src/lib/time.ts").then((t) => { const rg = t.daysRange(r.week, t.addDays(r.week, 6)); return [rg.from, rg.to]; })))
    .first<{ n: number }>();
  assert.equal(r.email.sent, raw!.n);
  assert.ok(r.upcoming.every((m) => m.client_id === a));
  const mail = weeklyMail(r, "https://app.test");
  assert.ok(mail.html.includes("Client A") && !mail.html.includes("Client B"));
  assert.ok(mail.text.includes("https://app.test/client"));
});

test("weekly emails: only clients with a user who logged in, once per week, retried after a failure", async () => {
  const db = createTestDb();
  const a = await createClient(db, { name: "Client A" });
  const b = await createClient(db, { name: "Client B" });
  const { token } = await inviteUser(db, { email: "boss@a.test", name: "Boss A", role: "client", clientId: a });
  await setPasswordWithToken(db, token, "invite", "a long password here");
  await inviteUser(db, { email: "never@b.test", name: "Never B", role: "client", clientId: b }); // no password yet
  const now = new Date("2026-12-14T07:00:00Z");

  const failing = fakeFetch(500);
  const first = await sendWeeklyEmails(db, CFG, "https://app.test", { now, fetchFn: failing.fn });
  assert.deepEqual(first.map((x) => [x.client, x.sent]), [[a, 0]]);
  assert.ok(first[0].error);

  const ok = fakeFetch();
  const second = await sendWeeklyEmails(db, CFG, "https://app.test", { now, fetchFn: ok.fn });
  assert.deepEqual(second, [{ client: a, sent: 1 }]);
  assert.equal(ok.calls[0].body.messageVersions[0].to[0].email, "boss@a.test");

  const third = await sendWeeklyEmails(db, CFG, "https://app.test", { now, fetchFn: ok.fn });
  assert.deepEqual(third, []);
  assert.equal(ok.calls.length, 1);
});
