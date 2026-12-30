// The email a lead replied to (feedback no. 16), against a fake Lemlist (fake data only).

import { test } from "node:test";
import assert from "node:assert/strict";
import { createTestDb } from "./d1-shim.ts";
import { createClient, setLemlistKey } from "../src/lib/admin.ts";
import { emailText, leadReply, replyExchange } from "../src/lib/lemlist-inbox.ts";

const ENC_KEY = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))));
const KEY = "0123456789abcdef0123456789abcdef";

const MESSAGES = [
  { type: "emailsSent", createdAt: "2026-12-01T09:00:00.000Z", subject: "Une idée pour Exemple SA", message: "<p>Bonjour Camille,</p><p>Premier e-mail.</p>" },
  { type: "emailsSent", createdAt: "2026-12-04T09:00:00.000Z", subject: "Re: Une idée pour Exemple SA", message: "<div>Bonjour Camille,<br>Je me permets de vous relancer &amp; de proposer un appel.</div>" },
  {
    type: "emailsReplied",
    createdAt: "2026-12-05T14:30:00.000Z",
    subject: "Re: Une idée pour Exemple SA",
    message: '<div>Bonjour,<br>Oui, appelez-moi jeudi &agrave; 10h.</div><div class="gmail_quote">Le 4 déc. 2026, Runia a écrit :<blockquote>Je me permets de vous relancer</blockquote></div>',
  },
  { type: "emailsSent", createdAt: "2026-12-08T09:00:00.000Z", subject: "Suite", message: "<p>Envoyé après la réponse.</p>" },
];

/** A fake Lemlist: records the requests, answers the lead lookup and the inbox. */
function fakeLemlist(opts: { leadStatus?: number; messages?: unknown[] } = {}) {
  const calls: { method: string; path: string }[] = [];
  const fetchFn = (async (url: string | URL | Request, init?: RequestInit) => {
    const u = new URL(String(url));
    calls.push({ method: init?.method ?? "GET", path: u.pathname + u.search });
    if (u.pathname === "/api/team") return new Response(JSON.stringify({ name: "Test" }));
    if (u.pathname.startsWith("/api/leads/")) {
      if (opts.leadStatus) return new Response("{}", { status: opts.leadStatus });
      return new Response(JSON.stringify([{ _id: "lea_1", contactId: "ctc_1" }, { _id: "lea_2", contactId: "ctc_1" }]));
    }
    if (u.pathname === "/api/inbox/ctc_1") return new Response(JSON.stringify({ data: opts.messages ?? MESSAGES, pagination: {} }));
    return new Response("{}", { status: 404 });
  }) as typeof fetch;
  return { calls, fetchFn };
}

test("email text: tags and scripts removed, entities decoded, the quoted thread dropped from a reply, long texts cut", () => {
  assert.equal(emailText("<p>Bonjour&nbsp;Camille,</p><p>Un &amp; deux &#233;t&eacute;</p>"), "Bonjour Camille,\nUn & deux été");
  assert.equal(emailText("<style>p{color:red}</style><script>alert(1)</script><b>Oui</b>"), "Oui");
  assert.equal(emailText("Oui, jeudi.<br><br>Le lun. 4 déc. 2026 à 09:00, Runia &lt;a@b.test&gt; a écrit :<br>&gt; Bonjour", { dropQuoted: true }), "Oui, jeudi.");
  assert.equal(emailText("D'accord.\n> ancien message\n> encore", { dropQuoted: true }), "D'accord.");
  assert.equal(emailText("Ok<blockquote>ancien</blockquote>", { dropQuoted: true }), "Ok");
  assert.ok(emailText("Ok<blockquote>cité</blockquote>").includes("cité"), "quotes stay in our own email");
  const long = emailText("a".repeat(5000));
  assert.equal(long.length, 1501);
  assert.ok(long.endsWith("…"));
});

test("the exchange is the lead's latest reply and the last email sent before it", () => {
  const x = replyExchange(MESSAGES)!;
  assert.equal(x.reply.at, "2026-12-05T14:30:00.000Z");
  assert.equal(x.reply.text, "Bonjour,\nOui, appelez-moi jeudi à 10h.");
  assert.equal(x.repliedTo!.at, "2026-12-04T09:00:00.000Z", "not the first email, and not the one sent after the reply");
  assert.equal(x.repliedTo!.subject, "Re: Une idée pour Exemple SA");
  assert.equal(x.repliedTo!.text, "Bonjour Camille,\nJe me permets de vous relancer & de proposer un appel.");
  assert.equal(replyExchange(MESSAGES.filter((m) => m.type === "emailsSent")), null, "no reply, nothing to show");
  const manual = replyExchange([
    { type: "emailsSent", createdAt: "2026-12-04T09:00:00.000Z", message: "<div>Voici le lien.</div><div class=\"gmail_quote\">Le 3 déc., Camille a écrit :<blockquote>Envoyez-moi le lien</blockquote></div>" },
    { type: "emailsReplied", createdAt: "2026-12-05T09:00:00.000Z", message: "<p>Merci</p>" },
  ])!;
  assert.equal(manual.repliedTo!.text, "Voici le lien.", "an email sent by hand in the thread: without the quoted messages");
  // The other field names of Lemlist's documentation are read too.
  const alt = replyExchange([{ type: "emailsReplied", sentAt: "2026-12-05T10:00:00.000Z", body: "<p>Oui</p>" }])!;
  assert.deepEqual(alt, { reply: { at: "2026-12-05T10:00:00.000Z", subject: "", text: "Oui" }, repliedTo: null });
});

test("a lead's reply is read from the client's own Lemlist account with GET requests only, and nothing is stored", async () => {
  const db = createTestDb();
  const id = await createClient(db, { name: "Client Test" });
  const noKey = await leadReply(db, ENC_KEY, id, "camille@exemple.test", fakeLemlist().fetchFn);
  assert.ok("note" in noKey && /clé Lemlist/.test(noKey.note));

  await setLemlistKey(db, ENC_KEY, id, KEY, fakeLemlist().fetchFn);
  const before = JSON.stringify(await db.prepare("SELECT (SELECT count(*) FROM email_events) AS e, (SELECT count(*) FROM prospects) AS p").first());
  const lemlist = fakeLemlist();
  const r = await leadReply(db, ENC_KEY, id, "camille+test@exemple.test", lemlist.fetchFn);
  assert.ok("exchange" in r);
  assert.equal(r.exchange.reply.text, "Bonjour,\nOui, appelez-moi jeudi à 10h.");
  assert.deepEqual(lemlist.calls, [
    { method: "GET", path: "/api/leads/camille%2Btest%40exemple.test?version=v2" },
    { method: "GET", path: "/api/inbox/ctc_1?limit=50" }, // the same contact in two campaigns is read once
  ]);
  assert.equal(JSON.stringify(await db.prepare("SELECT (SELECT count(*) FROM email_events) AS e, (SELECT count(*) FROM prospects) AS p").first()), before);

  // Nothing to show is a note, never an error on the page.
  const none = await leadReply(db, ENC_KEY, id, "x@exemple.test", fakeLemlist({ messages: [] }).fetchFn);
  assert.ok("note" in none && /pas de réponse/.test(none.note));
  const unknown = await leadReply(db, ENC_KEY, id, "x@exemple.test", fakeLemlist({ leadStatus: 404 }).fetchFn);
  assert.ok("note" in unknown && /ne connaît pas/.test(unknown.note));
  const limited = await leadReply(db, ENC_KEY, id, "x@exemple.test", fakeLemlist({ leadStatus: 429 }).fetchFn);
  assert.ok("note" in limited && /non disponible/.test(limited.note));
  const noEmail = await leadReply(db, ENC_KEY, id, null, fakeLemlist().fetchFn);
  assert.ok("note" in noEmail);
  const badKey = await leadReply(db, "not-a-key", id, "x@exemple.test", fakeLemlist().fetchFn);
  assert.ok("note" in badKey && /non disponible/.test(badKey.note));
});
