// Flunter API (read only). Runia OS never writes to Flunter: only GET requests live here.
// Confirmed so far: GET /v1/me and GET /v1/organization with the "x-api-key" header, answers
// wrapped in { data }. The calls / meetings endpoints and the sync come after Phase 0.

import type { Db } from "./db.ts";
import { encryptSecret } from "./crypto.ts";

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
}
