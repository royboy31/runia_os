// Allo API (read only): the calling tool Runia used before Flunter. Runia OS never writes to Allo:
// only GET requests, plus the documented search endpoints (POSTs that only read).
// Docs: https://www.withallo.com/docs. Base https://api.withallo.com, header "Authorization: Api-Key <key>".
// Phase 0 (this file): store the key and explore the account (counts and field structure only), so the
// import of the old calls is built on what Runia's account really holds.

import type { Db } from "./db.ts";
import { decryptSecret, encryptSecret } from "./crypto.ts";
import { obj, shapeOf, type Json } from "./flunter.ts";

const BASE = "https://api.withallo.com/v2/api";
export type AlloScheme = "Api-Key" | "raw";

export class AlloError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

function authHeader(key: string, scheme: AlloScheme) {
  return scheme === "raw" ? key : `Api-Key ${key}`;
}

async function alloFetch<T>(key: string, scheme: AlloScheme, path: string, fetchFn: typeof fetch, body?: unknown): Promise<T> {
  let res: Response;
  try {
    res = await fetchFn(BASE + path, {
      method: body === undefined ? "GET" : "POST",
      headers: { authorization: authHeader(key, scheme), accept: "application/json", ...(body === undefined ? {} : { "content-type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    throw new AlloError("Allo ne répond pas. Réessaie dans un instant.", 0);
  }
  if (res.status === 401) throw new AlloError("Allo a refusé cette clé API.", 401);
  if (res.status === 403) throw new AlloError("La clé Allo n'a pas le droit de lire ceci (permission manquante).", 403);
  if (res.status === 429) throw new AlloError("Allo limite le nombre de requêtes : réessaie plus tard.", 429);
  if (!res.ok) throw new AlloError(`Allo a répondu par une erreur (HTTP ${res.status}).`, res.status);
  try {
    return (await res.json()) as T;
  } catch {
    throw new AlloError("Allo a renvoyé une réponse illisible.", res.status);
  }
}

/** One read-only GET. */
export function alloGet<T>(key: string, scheme: AlloScheme, path: string, fetchFn: typeof fetch = fetch): Promise<T> {
  return alloFetch<T>(key, scheme, path, fetchFn);
}

/** The documented searches (conversation items, CRM people): POSTs that only read. The only POSTs allowed here. */
function alloSearchItems<T>(key: string, scheme: AlloScheme, body: unknown, fetchFn: typeof fetch): Promise<T> {
  return alloFetch<T>(key, scheme, "/conversations/items/search", fetchFn, body);
}
function alloSearchPeople<T>(key: string, scheme: AlloScheme, body: unknown, fetchFn: typeof fetch): Promise<T> {
  return alloFetch<T>(key, scheme, "/crm/people/search", fetchFn, body);
}

export interface AlloCheck {
  scheme: AlloScheme;
  team: string;
  scopes: string[];
}

/** Checks a key with GET /me: the documented "Api-Key" scheme first, then the bare key (older keys). */
export async function checkAlloKey(key: string, fetchFn: typeof fetch = fetch): Promise<AlloCheck> {
  let last: unknown;
  for (const scheme of ["Api-Key", "raw"] as const) {
    try {
      const me = obj(obj(await alloGet<unknown>(key, scheme, "/me", fetchFn)).data);
      const scopes = Array.isArray(me.scopes) ? me.scopes.map(String) : [];
      return { scheme, team: String(obj(me.team).name ?? "") || "Allo", scopes };
    } catch (e) {
      last = e;
      if (!(e instanceof AlloError) || e.status !== 401) throw e;
    }
  }
  throw last;
}

export interface AlloAccount {
  key_last4: string;
  team_name: string | null;
  scopes: string | null;
  connected_at: string;
}

export async function getAlloAccount(db: Db): Promise<AlloAccount | null> {
  return db.prepare("SELECT key_last4, team_name, scopes, connected_at FROM allo_account WHERE id = 1").first<AlloAccount>();
}

/** Checks the key against Allo (read only), then stores it encrypted. Replaces any older key. */
export async function setAlloKey(db: Db, encKey: string, rawKey: string, fetchFn: typeof fetch = fetch): Promise<AlloCheck> {
  const key = rawKey.trim();
  if (key.length < 8 || key.length > 512 || /\s/.test(key)) throw new AlloError("Cette clé n'a pas le bon format. Vérifie que tu as copié la clé entière.", 0);
  const c = await checkAlloKey(key, fetchFn);
  await db
    .prepare(
      `INSERT INTO allo_account (id, key_enc, key_last4, auth_scheme, team_name, scopes, connected_at) VALUES (1, ?1, ?2, ?3, ?4, ?5, ?6)
       ON CONFLICT (id) DO UPDATE SET key_enc = ?1, key_last4 = ?2, auth_scheme = ?3, team_name = ?4, scopes = ?5, connected_at = ?6`,
    )
    .bind(await encryptSecret(encKey, key), key.slice(-4), c.scheme, c.team, c.scopes.join(","), new Date().toISOString())
    .run();
  return c;
}

/** The stored key, decrypted, with its scheme (server side only, never sent to a page). */
export async function getAlloKey(db: Db, encKey: string): Promise<{ key: string; scheme: AlloScheme } | null> {
  const row = await db.prepare("SELECT key_enc, auth_scheme FROM allo_account WHERE id = 1").first<{ key_enc: string; auth_scheme: string }>();
  return row ? { key: await decryptSecret(encKey, row.key_enc), scheme: row.auth_scheme === "raw" ? "raw" : "Api-Key" } : null;
}

// ---- Phase 0: what does Runia's Allo account hold? ----------------------------------------------
// Counts only (calls, SMS, per month, user, line, result), tag names, the structure of a call (field
// names and types), and how many calls of a sample match a Runia prospect by phone number. Never a
// prospect's data.

export interface AlloOverview {
  team: string;
  scopes: string[];
  users: { id: string; name: string; role: string; status: string; calls: number | null }[];
  numbers: { number: string; name: string; users: string; calls: number | null }[];
  totals: { calls: number | null; sms: number | null; outbound: number | null; answered: number | null; voicemail: number | null };
  firstCall: string | null;
  lastCall: string | null;
  months: { month: string; calls: number | null }[];
  tags: string[];
  people: { total: number | null; withEmail: number | null };
  sample: { size: number; withContact: number; withTags: number; tagCounts: [string, number][]; results: [string, number][]; withExtractedEmail: number; matchOne: number; matchSeveral: number; matchNone: number };
  callShape: string[];
  errors: string[];
}

const MAX_MONTHS = 18; // the whole explorer stays under the 50 subrequests of a Workers Free run
const str = (v: unknown) => (v == null ? "" : String(v));
function dataList(v: unknown): Json[] {
  const d = obj(v).data;
  return Array.isArray(d) ? (d as Json[]) : [];
}
function pageTotal(v: unknown): number | null {
  const t = obj(obj(v).pagination).total_count;
  return typeof t === "number" ? t : null;
}
/** Phone number key for matching: digits only, last 9 (same number written +32 4.. or 04..). */
export function phoneKey(v: unknown): string {
  const d = str(v).replace(/\D/g, "");
  return d.length >= 8 ? d.slice(-9) : "";
}
function countBy(values: string[]): [string, number][] {
  const m = new Map<string, number>();
  for (const v of values) m.set(v, (m.get(v) ?? 0) + 1);
  return [...m.entries()].sort((a, b) => b[1] - a[1]);
}
function lastDay(month: string): string {
  const [y, m] = month.split("-").map(Number);
  return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
}
function monthsBetween(from: string, to: string): string[] {
  const out: string[] = [];
  let [y, m] = from.slice(0, 7).split("-").map(Number);
  const end = to.slice(0, 7);
  for (;;) {
    const k = `${y}-${String(m).padStart(2, "0")}`;
    out.push(k);
    if (k >= end) return out;
    if (++m > 12) (m = 1), y++;
  }
}

/** prospectPhones: phone key -> the clients that have a prospect with that number (from D1, never shown). */
export async function exploreAllo(key: string, scheme: AlloScheme, fetchFn: typeof fetch = fetch, prospectPhones: Map<string, Set<string>> = new Map(), now = new Date()): Promise<AlloOverview> {
  const errors: string[] = [];
  const safe = async (label: string, run: () => Promise<unknown>): Promise<unknown> => {
    try {
      return await run();
    } catch (e) {
      errors.push(`${label} : ${e instanceof Error ? e.message : e}`);
      return null;
    }
  };
  const get = (path: string) => safe(path.split("?")[0], () => alloGet<unknown>(key, scheme, path, fetchFn));
  const search = (label: string, body: Json) => safe(`recherche ${label}`, () => alloSearchItems<unknown>(key, scheme, { page: 1, size: 1, ...body }, fetchFn));
  const count = async (label: string, body: Json) => pageTotal(await search(label, { type: "CALL", ...body }));

  const me = obj(obj(await get("/me")).data);
  const rawUsers = dataList(await get("/users"));
  const rawNumbers = dataList(await get("/numbers")).filter((n) => n.number);

  const totals = {
    calls: await count("appels", {}),
    sms: pageTotal(await search("SMS", { type: "SMS" })),
    outbound: await count("sortants", { direction: "OUTBOUND" }),
    answered: await count("répondus", { result: "ANSWERED" }),
    voicemail: await count("messagerie", { result: "VOICEMAIL" }),
  };
  const firstCall = str(dataList(await search("premier appel", { type: "CALL", sort: "DATE_ASC" }))[0]?.date) || null;
  const lastCall = str(dataList(await search("dernier appel", { type: "CALL", sort: "DATE_DESC" }))[0]?.date) || null;

  const users: AlloOverview["users"] = [];
  for (const u of rawUsers) users.push({ id: str(u.id), name: str(u.name), role: str(u.role), status: str(u.status), calls: await count(`appels de ${str(u.name)}`, { user_id: str(u.id) }) });
  const numbers: AlloOverview["numbers"] = [];
  for (const n of rawNumbers.slice(0, 8))
    numbers.push({
      number: str(n.number),
      name: str(n.name),
      users: (Array.isArray(n.users) ? (n.users as Json[]) : []).map((u) => str(u.name)).join(", "),
      calls: await count(`appels de la ligne ${str(n.number)}`, { allo_number: str(n.number) }),
    });

  let months: AlloOverview["months"] = [];
  if (firstCall && lastCall) {
    let list = monthsBetween(firstCall, lastCall);
    if (list.length > MAX_MONTHS) {
      errors.push(`${list.length} mois d'historique : seuls les ${MAX_MONTHS} derniers sont comptés.`);
      list = list.slice(-MAX_MONTHS);
    }
    for (const m of list) months.push({ month: m, calls: await count(`mois ${m}`, { date: { from: `${m}-01`, to: lastDay(m) } }) });
  }

  const tags = dataList(await get("/tags")).map((t) => str(t.name ?? t.key)).filter(Boolean);
  const people = {
    total: pageTotal(await safe("contacts", () => alloSearchPeople<unknown>(key, scheme, { page: 1, size: 1 }, fetchFn))),
    withEmail: pageTotal(await safe("contacts avec e-mail", () => alloSearchPeople<unknown>(key, scheme, { page: 1, size: 1, filters: { email: "@" } }, fetchFn))),
  };

  // A sample of the 100 latest calls: counts only.
  const sampleRes = await safe("échantillon", () => alloSearchItems<unknown>(key, scheme, { page: 1, size: 100, type: "CALL", sort: "DATE_DESC" }, fetchFn));
  const calls = dataList(sampleRes);
  let matchOne = 0;
  let matchSeveral = 0;
  for (const c of calls) {
    const clients = prospectPhones.get(phoneKey(c.contact_number));
    if (!clients) continue;
    if (clients.size === 1) matchOne++;
    else matchSeveral++;
  }
  const tagsOf = (c: Json) => (Array.isArray(c.tags) ? c.tags.map(String) : []);
  const sample = {
    size: calls.length,
    withContact: calls.filter((c) => Array.isArray(c.contacts) && c.contacts.length > 0).length,
    withTags: calls.filter((c) => tagsOf(c).length > 0).length,
    tagCounts: countBy(calls.flatMap(tagsOf)).slice(0, 30),
    results: countBy(calls.map((c) => str(c.result) || "—")),
    withExtractedEmail: calls.filter((c) => {
      const e = obj(obj(c.extracted_data).contact).emails;
      return Array.isArray(e) && e.length > 0;
    }).length,
    matchOne,
    matchSeveral,
    matchNone: calls.length - matchOne - matchSeveral,
  };

  return {
    team: str(obj(me.team).name),
    scopes: Array.isArray(me.scopes) ? me.scopes.map(String) : [],
    users,
    numbers,
    totals,
    firstCall,
    lastCall,
    months,
    tags,
    people,
    sample,
    callShape: calls[0] ? shapeOf(calls[0]) : [],
    errors,
  };
}

/** Prospect phone keys of active clients, for matching Allo calls (never shown). */
export async function prospectPhoneIndex(db: Db): Promise<Map<string, Set<string>>> {
  const { results } = await db
    .prepare("SELECT p.client_id, p.phone FROM prospects p JOIN clients c ON c.id = p.client_id WHERE c.status = 'active' AND p.phone IS NOT NULL AND p.source <> 'demo'")
    .all<{ client_id: string; phone: string }>();
  const out = new Map<string, Set<string>>();
  for (const r of results) {
    const k = phoneKey(r.phone);
    if (!k) continue;
    if (!out.has(k)) out.set(k, new Set());
    out.get(k)!.add(r.client_id);
  }
  return out;
}
