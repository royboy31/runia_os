// The email a lead replied to, and their reply (Guillaume's feedback no. 16, 24/12/2026).
// Read from Lemlist when a setter opens the lead's history, shown once, and never stored: Runia OS keeps no email content.
// Read only: two GET requests (the lead's contact id, then that contact's messages).

import type { Db } from "./db.ts";
import { decryptSecret } from "./crypto.ts";
import { lemlistGet, LemlistError } from "./lemlist.ts";

/** One message of a Lemlist conversation, as GET /api/inbox/{contactId} returns it (only what we read). */
export interface InboxMessage {
  type?: string;
  createdAt?: string;
  sentAt?: string;
  subject?: string;
  message?: string;
  body?: string;
}

export interface ExchangePart {
  at: string;
  subject: string;
  text: string;
}
/** The lead's latest reply, and the email we sent just before it. */
export interface ReplyExchange {
  reply: ExchangePart;
  repliedTo: ExchangePart | null;
}

const MAX_TEXT = 1500;
// Named entities common in French emails (numeric ones are decoded apart).
const ENTITIES: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ",
  eacute: "é", egrave: "è", ecirc: "ê", euml: "ë", agrave: "à", acirc: "â", ccedil: "ç", ugrave: "ù", ucirc: "û", uuml: "ü",
  ocirc: "ô", icirc: "î", iuml: "ï", oelig: "œ", Eacute: "É", Egrave: "È", Agrave: "À", Ccedil: "Ç",
  rsquo: "’", lsquo: "‘", ldquo: "“", rdquo: "”", laquo: "«", raquo: "»", hellip: "…", ndash: "–", mdash: "—", euro: "€",
};
// Where the quoted earlier messages start in a reply: we show what the lead wrote, not the thread below it.
const QUOTE_START = [
  /^\s*>/,
  /^\s*(le|on)\b.{5,200}\b(a écrit|wrote)\s*:?\s*$/i,
  /^\s*-{2,}\s*(message d'origine|original message|message transféré|forwarded message)/i,
  /^\s*(de|from)\s*:\s.+@/i,
];

/** HTML email -> plain text, without scripts, styles or quoted blocks; long texts are cut. */
export function emailText(html: string, opts: { dropQuoted?: boolean } = {}): string {
  let s = String(html ?? "")
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<(script|style|head|title)\b[\s\S]*?<\/\1\s*>/gi, "");
  if (opts.dropQuoted) s = s.replace(/<blockquote\b[\s\S]*$/i, "").replace(/<div[^>]*class="[^"]*(gmail_quote|moz-cite-prefix|yahoo_quoted)[\s\S]*$/i, "");
  s = s
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|tr|li|h[1-6]|table|blockquote)\s*>/gi, "\n")
    .replace(/<[^>]*>/g, "")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Math.min(Number(n), 0x10ffff)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(Math.min(parseInt(n, 16), 0x10ffff)))
    .replace(/&([a-z]+);/gi, (m, n) => ENTITIES[n] ?? ENTITIES[n.toLowerCase()] ?? m);
  let lines = s.split(/\r?\n/).map((l) => l.replace(/[ \t\u00a0]+/g, " ").trim());
  if (opts.dropQuoted) {
    const cut = lines.findIndex((l) => QUOTE_START.some((re) => re.test(l)));
    if (cut >= 0) lines = lines.slice(0, cut);
  }
  // Many mail programs put every line in its own paragraph: blank lines are dropped so the text stays compact.
  const text = lines.filter((l) => l).join("\n").trim();
  return text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT).trimEnd()}…` : text;
}

const part = (m: InboxMessage, dropQuoted: boolean): ExchangePart => ({
  at: m.createdAt ?? m.sentAt ?? "",
  subject: (m.subject ?? "").trim().slice(0, 200),
  text: emailText(m.message ?? m.body ?? "", { dropQuoted }),
});

/** The latest reply among these messages and the last email sent before it. null when the lead never replied. */
export function replyExchange(messages: InboxMessage[]): ReplyExchange | null {
  const when = (m: InboxMessage) => m.createdAt ?? m.sentAt ?? "";
  const sorted = messages.filter((m) => when(m)).sort((a, b) => (when(a) < when(b) ? -1 : 1));
  const reply = sorted.filter((m) => m.type === "emailsReplied").pop();
  if (!reply) return null;
  const sent = sorted.filter((m) => m.type === "emailsSent" && when(m) <= when(reply)).pop();
  // An email sent by hand inside the thread quotes the earlier messages too: both parts show only their own text.
  return { reply: part(reply, true), repliedTo: sent ? part(sent, true) : null };
}

/** Contact ids of the leads with this email in the account (the same person can be in several campaigns). */
export async function fetchContactIds(key: string, email: string, fetchFn: typeof fetch = fetch): Promise<string[]> {
  const body = await lemlistGet<unknown>(key, `/leads/${encodeURIComponent(email)}?version=v2`, fetchFn);
  const leads = Array.isArray(body) ? body : body ? [body] : [];
  return [...new Set(leads.map((l) => (l as { contactId?: unknown })?.contactId).filter((x): x is string => typeof x === "string" && !!x))];
}

export async function fetchContactMessages(key: string, contactId: string, fetchFn: typeof fetch = fetch): Promise<InboxMessage[]> {
  const body = await lemlistGet<{ data?: InboxMessage[] } | InboxMessage[]>(key, `/inbox/${encodeURIComponent(contactId)}?limit=50`, fetchFn);
  return Array.isArray(body) ? body : Array.isArray(body?.data) ? body.data : [];
}

export type LeadReply = { exchange: ReplyExchange } | { note: string };

/**
 * What a lead answered, read live from the Lemlist account of the lead's own client. Never throws: a note says
 * why there is nothing to show. The caller gives the client id of the lead (from the database, never from a form).
 */
export async function leadReply(db: Db, encKey: string, clientId: string, email: string | null, fetchFn: typeof fetch = fetch): Promise<LeadReply> {
  if (!email) return { note: "Pas d'adresse e-mail pour ce lead." };
  const row = await db.prepare("SELECT lemlist_key_enc FROM clients WHERE id = ?").bind(clientId).first<{ lemlist_key_enc: string | null }>();
  if (!row?.lemlist_key_enc) return { note: "Ce client n'a pas de clé Lemlist : pas de message à afficher." };
  try {
    const key = await decryptSecret(encKey, row.lemlist_key_enc);
    const contacts = await fetchContactIds(key, email, fetchFn);
    const messages: InboxMessage[] = [];
    for (const id of contacts.slice(0, 2)) messages.push(...(await fetchContactMessages(key, id, fetchFn)));
    const exchange = replyExchange(messages);
    return exchange ? { exchange } : { note: "Lemlist n'a pas de réponse par e-mail de ce lead." };
  } catch (e) {
    if (e instanceof LemlistError && e.status === 404) return { note: "Lemlist ne connaît pas ce lead." };
    return { note: e instanceof LemlistError ? `Message non disponible : ${e.message}` : "Message non disponible pour l'instant." };
  }
}
