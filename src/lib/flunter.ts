// Flunter API (read only). Runia OS never writes to Flunter: only GET requests live here.
// Header "x-api-key", answers wrapped in { data } (lists: { data: { results, totalItems, totalPages } }).
// Docs: https://api.flunter.com/v1/doc. The sync that copies calls and callbacks is src/lib/flunter-sync.ts.

import type { Db } from "./db.ts";
import { decryptSecret, encryptSecret } from "./crypto.ts";

const BASE = "https://api.flunter.com/v1";

export class FlunterError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

/** One read-only GET. Throws a FlunterError with a French message. */
export async function flunterGet<T>(key: string, path: string, fetchFn: typeof fetch = fetch): Promise<T> {
  let res: Response;
  try {
    res = await fetchFn(BASE + path, { method: "GET", headers: { "x-api-key": key, accept: "application/json" }, signal: AbortSignal.timeout(15_000) });
  } catch {
    throw new FlunterError("Flunter ne répond pas. Réessaie dans un instant.", 0);
  }
  if (res.status === 401 || res.status === 403) throw new FlunterError("Flunter a refusé cette clé API.", res.status);
  if (res.status === 429) throw new FlunterError("Flunter limite le nombre de requêtes : réessaie plus tard.", 429);
  if (!res.ok) throw new FlunterError(`Flunter a répondu par une erreur (HTTP ${res.status}).`, res.status);
  try {
    return (await res.json()) as T;
  } catch {
    throw new FlunterError("Flunter a renvoyé une réponse illisible.", res.status);
  }
}

/** Checks a key with read-only calls; returns the organization name (or the key owner's name). */
export async function checkFlunterKey(key: string, fetchFn: typeof fetch = fetch): Promise<string> {
  const me = (await flunterGet<{ data?: Record<string, unknown> }>(key, "/me", fetchFn)).data ?? {};
  let org = "";
  try {
    org = String((await flunterGet<{ data?: { name?: string } }>(key, "/organization", fetchFn)).data?.name ?? "");
  } catch {
    /* the organization is only a label */
  }
  const who = String(me.name ?? ([me.firstName, me.lastName].filter(Boolean).join(" ") || me.email || ""));
  return org || who || "Flunter";
}

export interface FlunterAccount {
  key_last4: string;
  org_name: string | null;
  connected_at: string;
  last_run_at: string | null;
  last_ok_at: string | null;
  last_error: string | null;
}

export async function getFlunterAccount(db: Db): Promise<FlunterAccount | null> {
  return db.prepare("SELECT key_last4, org_name, connected_at, last_run_at, last_ok_at, last_error FROM flunter_account WHERE id = 1").first<FlunterAccount>();
}

/** Checks the key against Flunter (read only), then stores it encrypted. Replaces any older key. */
export async function setFlunterKey(db: Db, encKey: string, rawKey: string, fetchFn: typeof fetch = fetch): Promise<string> {
  const key = rawKey.trim();
  if (key.length < 8 || key.length > 512 || /\s/.test(key)) throw new FlunterError("Cette clé n'a pas le bon format. Vérifie que tu as copié la clé entière.", 0);
  const org = await checkFlunterKey(key, fetchFn);
  await db
    .prepare(
      `INSERT INTO flunter_account (id, key_enc, key_last4, org_name, connected_at) VALUES (1, ?1, ?2, ?3, ?4)
       ON CONFLICT (id) DO UPDATE SET key_enc = ?1, key_last4 = ?2, org_name = ?3, connected_at = ?4, last_error = NULL`,
    )
    .bind(await encryptSecret(encKey, key), key.slice(-4), org, new Date().toISOString())
    .run();
  return org;
}

/**
 * One-time import of a key handed over as the FLUNTER_IMPORT_KEY secret (from runia-connect), so the key
 * never passes through anyone's screen or disk. Only when no key is stored yet; a key an admin saved wins.
 * Returns the organization name when it imported, null otherwise.
 */
export async function importFlunterKey(db: Db, encKey: string, importKey: string | undefined, fetchFn: typeof fetch = fetch): Promise<string | null> {
  if (!importKey?.trim()) return null;
  if (await db.prepare("SELECT 1 FROM flunter_account WHERE id = 1").first()) return null;
  return setFlunterKey(db, encKey, importKey, fetchFn);
}

/** The stored key, decrypted (server side only, never sent to a page). null when none is stored. */
export async function getFlunterKey(db: Db, encKey: string): Promise<string | null> {
  const row = await db.prepare("SELECT key_enc FROM flunter_account WHERE id = 1").first<{ key_enc: string }>();
  return row ? decryptSecret(encKey, row.key_enc) : null;
}

// ---- Phase 0: what does Runia's Flunter account hold? -------------------------------------------
// Read-only overview for the admin page. It returns counts, labels (users, workspaces, campaigns,
// outcomes) and the *structure* of a call and a task (field names and types), never a prospect's data.

export interface FlunterOverview {
  users: { uuid: string; name: string; email: string; role: string }[];
  workspaces: { uuid: string; name: string }[];
  outcomes: { id: string; label: string; group: string }[];
  campaigns: { total: number | null; names: string[] };
  calls30d: { total: number | null; byStatus: { status: string; n: number | null }[] };
  tasks: { status: string; n: number | null }[];
  stats30d: Record<string, number> | null;
  contactsTotal: number | null;
  callShape: string[];
  taskShape: string[];
  prefsShape: string[];
  errors: string[];
}

const CALL_STATUS: Record<number, string> = { 0: "Créé", 1: "Lancé", 2: "Sonne", 3: "Connecté", 4: "Pas de réponse", 5: "Occupé", 6: "Annulé", 7: "Terminé", 8: "Échec" };
export type OutcomeGroup = "success" | "follow_up" | "refusal" | "unreachable" | "wrong_contact";
/** Outcome group from its value (fixed ranges from the Flunter API spec, "Call Outcome Groups"). */
export function outcomeGroupKey(v: number | null | undefined): OutcomeGroup | null {
  if (v == null || !Number.isFinite(v)) return null;
  const inR = (lo: number, hi: number) => v >= lo && v <= hi;
  if (v === 1 || inR(17, 25)) return "success";
  if (inR(2, 4) || inR(26, 32)) return "follow_up";
  if (inR(5, 7) || inR(33, 39)) return "refusal";
  if (inR(9, 12) || inR(40, 46)) return "unreachable";
  if (inR(13, 16) || inR(47, 51)) return "wrong_contact";
  return null;
}
export const OUTCOME_GROUP_FR: Record<OutcomeGroup, string> = {
  success: "succès",
  follow_up: "à relancer",
  refusal: "refus",
  unreachable: "injoignable",
  wrong_contact: "mauvais contact",
};
export function outcomeGroup(v: number): string {
  const k = outcomeGroupKey(v);
  return k ? OUTCOME_GROUP_FR[k] : "?";
}
const TASK_STATUS: Record<number, string> = { 1: "À faire", 2: "En retard", 3: "Terminée" };

export type Json = Record<string, unknown>;
export const obj = (v: unknown): Json => (v && typeof v === "object" && !Array.isArray(v) ? (v as Json) : {});
/** A list answer: { results } or { data: { results } } or { data: [] }. */
export function listOf(v: unknown): Json[] {
  const o = obj(v);
  const d = o.data;
  const r = o.results ?? obj(d).results ?? d;
  return Array.isArray(r) ? (r as Json[]) : [];
}
export function totalOf(v: unknown): number | null {
  const o = obj(v);
  const t = o.totalItems ?? obj(o.data).totalItems;
  return typeof t === "number" ? t : null;
}
/** Number of pages of a list answer, when given. */
export function pagesOf(v: unknown): number | null {
  const o = obj(v);
  const t = o.totalPages ?? obj(o.data).totalPages;
  return typeof t === "number" ? t : null;
}
const str = (v: unknown) => (v == null ? "" : String(v));

/** French names of Flunter's built-in outcomes (seen in Runia's account, 17/12). */
const BUILT_IN_OUTCOME_FR: Record<string, string> = {
  MEETING_BOOKED: "Rendez-vous pris",
  CALL_BACK_LATER: "Rappeler plus tard",
  SEND_MAIL_INFO: "Envoyer des infos par mail",
  NOT_INTERESTED: "Pas intéressé",
  ALREADY_EQUIPPED: "Déjà équipé",
  HANG_UP: "A raccroché",
  NO_ANSWER: "Pas de réponse",
  WENT_TO_VOICEMAIL: "Messagerie vocale",
  BAD_NUMBER: "Mauvais numéro",
  WRONG_PERSON: "Mauvaise personne",
  LEFT_COMPANY: "A quitté l'entreprise",
  TO_FILL: "À compléter",
};

/**
 * Outcome labels from the organization settings: value -> label. Built-in outcomes come as translation keys
 * ("enum.call.outcome.NOT_INTERESTED"): those get their French name, or the name of their group when unknown.
 */
export function outcomeLabels(prefsRes: unknown): Map<number, string> {
  const prefs = obj(obj(prefsRes).data);
  const raw = Array.isArray(prefs.outcomes) ? (prefs.outcomes as Json[]) : (Object.values(obj(prefs.outcomes)) as Json[]);
  const out = new Map<number, string>();
  for (const o of raw) {
    const v = Number(obj(o).value ?? obj(o).id);
    if (!Number.isFinite(v)) continue;
    const label = str(obj(o).label).trim();
    const g = outcomeGroupKey(v);
    const fallback = g ? OUTCOME_GROUP_FR[g][0].toUpperCase() + OUTCOME_GROUP_FR[g].slice(1) : "";
    const key = /^(?:\w+\.)*outcome\.(\w+)$/i.exec(label)?.[1].toUpperCase();
    out.set(v, label && !key ? label.slice(0, 120) : (key && BUILT_IN_OUTCOME_FR[key]) || fallback || label);
  }
  return out;
}

/** Field paths and types of a value, without any value: "contact.uuid: string". */
/** withValues (settings only, never prospect data): every array item and each value, cut at 80 characters. */
export function shapeOf(v: unknown, prefix = "", depth = 0, out: string[] = [], withValues = false): string[] {
  if (out.length >= (withValues ? 400 : 80)) return out;
  if (Array.isArray(v)) {
    out.push(`${prefix}: array(${v.length})`);
    if (withValues) v.forEach((x, i) => depth < 5 && shapeOf(x, `${prefix}[${i}]`, depth + 1, out, true));
    else if (v.length && depth < 4) shapeOf(v[0], prefix + "[]", depth + 1, out);
  } else if (v && typeof v === "object") {
    if (prefix) out.push(`${prefix}: object`);
    if (depth < (withValues ? 5 : 4)) for (const [k, x] of Object.entries(v)) shapeOf(x, prefix ? `${prefix}.${k}` : k, depth + 1, out, withValues);
  } else {
    out.push(withValues ? `${prefix}: ${JSON.stringify(v)?.slice(0, 80)}` : `${prefix}: ${v === null ? "null" : typeof v}`);
  }
  return out;
}

function isoDay(d: Date) {
  return d.toISOString().slice(0, 10);
}

export async function exploreFlunter(key: string, fetchFn: typeof fetch = fetch, now = new Date()): Promise<FlunterOverview> {
  const errors: string[] = [];
  const get = async (path: string): Promise<unknown> => {
    try {
      return await flunterGet<unknown>(key, path, fetchFn);
    } catch (e) {
      errors.push(`${path.split("?")[0]} : ${e instanceof Error ? e.message : e}`);
      return null;
    }
  };
  const to = isoDay(now);
  const from = isoDay(new Date(now.getTime() - 29 * 86_400_000));
  const range = `search[dateRange][from]=${from}&search[dateRange][to]=${to}`;

  const usersRes = await get("/users");
  const users = listOf(usersRes).map((u) => ({
    uuid: str(u.uuid),
    name: str(u.name) || [u.firstName, u.lastName].filter(Boolean).join(" "),
    email: str(u.email),
    role: u.isAdmin ? "admin" : u.isManager ? "manager" : "utilisateur",
  }));
  const workspaces = listOf(await get("/workspaces?limit=100")).map((w) => ({ uuid: str(w.uuid), name: str(w.name) }));

  const prefsRes = await get("/organization/preferences");
  const prefs = obj(obj(prefsRes).data);
  // Documented shape: a map keyed by outcome value, each { label, value, enabled, editable, custom }. No group field:
  // the group comes from the value ranges in the API spec. Disabled outcomes are left out.
  const rawOutcomes = Array.isArray(prefs.outcomes) ? (prefs.outcomes as Json[]) : (Object.values(obj(prefs.outcomes)) as Json[]);
  const outcomes = rawOutcomes
    .filter((o) => o && o.enabled !== false)
    .map((o) => ({
      id: str(o.value ?? o.id),
      label: str(o.label ?? o.name) + (o.custom ? " (perso)" : ""),
      group: outcomeGroup(Number(o.value ?? o.id)),
    }));

  const campaignsRes = await get("/campaigns?limit=200&sort[updatedAt]=DESC");
  const callsRes = await get(`/calls?limit=1&${range}`);
  const byStatus: { status: string; n: number | null }[] = [];
  for (const s of [3, 4, 5, 7, 8]) byStatus.push({ status: CALL_STATUS[s], n: totalOf(await get(`/calls?limit=1&${range}&search[callStatus][]=${s}`)) });
  const tasks: { status: string; n: number | null }[] = [];
  let taskSample: unknown = null;
  for (const s of [1, 2, 3]) {
    const r = await get(`/tasks?limit=1&search[status][]=${s}`);
    taskSample ??= listOf(r)[0] ?? null;
    tasks.push({ status: TASK_STATUS[s], n: totalOf(r) });
  }
  const statsRaw = obj(await get(`/statistics/global?${range}`));
  const statItem = obj(listOf(statsRaw)[0] ?? statsRaw.data);
  const stats30d = Object.fromEntries(Object.entries(statItem).filter(([, v]) => typeof v === "number")) as Record<string, number>;

  return {
    users,
    workspaces,
    outcomes,
    campaigns: { total: totalOf(campaignsRes), names: listOf(campaignsRes).map((c) => str(c.name)) },
    calls30d: { total: totalOf(callsRes), byStatus },
    tasks,
    stats30d: Object.keys(stats30d).length ? stats30d : null,
    contactsTotal: totalOf(await get("/contacts?limit=1")),
    callShape: listOf(callsRes)[0] ? shapeOf(listOf(callsRes)[0]) : [],
    taskShape: taskSample ? shapeOf(taskSample) : [],
    // Settings only (labels, no prospect data): kept whole while the outcomes format is not known.
    prefsShape: prefsRes ? shapeOf(prefsRes, "", 0, [], true) : [],
    errors,
  };
}

/** Links a setter to their Flunter user id (or unlinks with ""). One Flunter user per setter. */
export async function setSetterFlunterId(db: Db, setterUserId: string, flunterUserId: string): Promise<void> {
  const id = flunterUserId.trim();
  if (id.length > 100 || /\s/.test(id)) throw new FlunterError("Identifiant Flunter invalide.", 0);
  if (id) {
    const taken = await db.prepare("SELECT user_id FROM setters WHERE flunter_user_id = ? AND user_id <> ?").bind(id, setterUserId).first();
    if (taken) throw new FlunterError("Cet identifiant Flunter est déjà relié à un autre commercial.", 0);
  }
  const r = await db.prepare("UPDATE setters SET flunter_user_id = ? WHERE user_id = ?").bind(id || null, setterUserId).run();
  if (!r.meta.changes) throw new FlunterError("Commercial introuvable.", 0);
  // Calls already read for that Flunter user, and not yet counted for anyone, now count for this setter.
  if (id) await db.prepare("UPDATE calls SET setter_user_id = ? WHERE source = 'flunter' AND flunter_user_id = ? AND setter_user_id IS NULL").bind(setterUserId, id).run();
}
