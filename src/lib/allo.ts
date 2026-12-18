// Allo API (read only): the calling tool Runia used before Flunter. Runia OS never writes to Allo:
// only GET requests, plus the documented search endpoint (a POST that only reads).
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

/** The documented search of conversation items: a POST that only reads. The only POST allowed here. */
function alloSearchItems<T>(key: string, scheme: AlloScheme, body: unknown, fetchFn: typeof fetch): Promise<T> {
  return alloFetch<T>(key, scheme, "/conversations/items/search", fetchFn, body);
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
// Team members, Allo lines, and per line the number of conversations and their date range. Of the
// calls themselves only the *structure* (field names and types) is shown, never a prospect's data.

export interface AlloOverview {
  team: string;
  scopes: string[];
  users: { name: string; email: string; role: string; status: string }[];
  numbers: { number: string; name: string; type: string; users: string; conversations: number | null; newest: string | null; oldest: string | null }[];
  items: { total: number | null; shape: string[] };
  conversationShape: string[];
  errors: string[];
}

const MAX_NUMBERS = 12; // 3 requests per line: stays under the 50 subrequests of a Workers Free run

const str = (v: unknown) => (v == null ? "" : String(v));
function dataList(v: unknown): Json[] {
  const d = obj(v).data;
  return Array.isArray(d) ? (d as Json[]) : [];
}
function pageTotal(v: unknown): number | null {
  const t = obj(obj(v).pagination).total_count;
  return typeof t === "number" ? t : null;
}
/** The latest activity date of a conversation, whatever the field is called. */
function activityOf(c: Json | undefined): string | null {
  if (!c) return null;
  for (const k of ["last_activity_at", "last_activity", "updated_at", "date", "created_at"]) if (typeof c[k] === "string") return c[k] as string;
  const last = obj(c.last_item ?? c.last_message);
  return typeof last.date === "string" ? last.date : null;
}

export async function exploreAllo(key: string, scheme: AlloScheme, fetchFn: typeof fetch = fetch): Promise<AlloOverview> {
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

  const me = obj(obj(await get("/me")).data);
  const users = dataList(await get("/users")).map((u) => ({ name: str(u.name), email: str(u.email), role: str(u.role), status: str(u.status) }));
  const allNumbers = dataList(await get("/numbers")).filter((n) => n.number);
  if (allNumbers.length > MAX_NUMBERS) errors.push(`${allNumbers.length} lignes Allo : seules les ${MAX_NUMBERS} premières sont comptées.`);

  let conversationShape: string[] = [];
  const numbers: AlloOverview["numbers"] = [];
  for (const n of allNumbers.slice(0, MAX_NUMBERS)) {
    const q = `allo_number=${encodeURIComponent(str(n.number))}`;
    const first = await get(`/conversations?${q}&page=1&size=1`);
    const total = pageTotal(first);
    if (!conversationShape.length && dataList(first)[0]) conversationShape = shapeOf(dataList(first)[0]);
    const last = total && total > 1 ? await get(`/conversations?${q}&page=${total}&size=1`) : first;
    numbers.push({
      number: str(n.number),
      name: str(n.name),
      type: str(n.type),
      users: (Array.isArray(n.users) ? (n.users as Json[]) : []).map((u) => str(u.name)).join(", "),
      conversations: total,
      newest: activityOf(dataList(first)[0]),
      oldest: activityOf(dataList(last)[0]),
    });
  }

  // One call item, for its structure only. The search body is not fully documented: errors are shown, not fatal.
  const search = await safe("/conversations/items/search", () => alloSearchItems<unknown>(key, scheme, { page: 1, size: 1 }, fetchFn));
  const item = dataList(search)[0];

  return {
    team: str(obj(me.team).name),
    scopes: Array.isArray(me.scopes) ? me.scopes.map(String) : [],
    users,
    numbers,
    items: { total: pageTotal(search), shape: item ? shapeOf(item) : [] },
    conversationShape,
    errors,
  };
}
