// Prospects of one client with per-lead numbers: emails sent / opened / replied, calls, last contact
// and a status. Client pages reach these only through clientScope() (session client); admin pages
// call them directly with the client they are looking at, or use the *AllClients versions.

import type { Db } from "./db.ts";

export const PROSPECT_FILTERS = {
  tous: "Tous",
  rdv: "Rendez-vous",
  interesses: "Intéressés",
  repondu: "Ont répondu",
  "ouvert-sans-reponse": "Ouvert sans réponse",
  "jamais-ouvert": "Jamais ouvert",
  appeles: "Appelés",
  "pas-appeles": "Pas encore appelés",
} as const;
export type ProspectFilter = keyof typeof PROSPECT_FILTERS;

const FILTER_SQL: Record<ProspectFilter, string> = {
  tous: "1",
  rdv: "meetings > 0",
  interesses: "interested_at IS NOT NULL AND interested_at > coalesce(not_interested_at, '')",
  repondu: "replied > 0",
  "ouvert-sans-reponse": "opened > 0 AND replied = 0",
  "jamais-ouvert": "sent > 0 AND opened = 0",
  appeles: "calls > 0",
  "pas-appeles": "calls = 0",
};

// SQLite's lower() and LIKE only fold ASCII letters: fold the accents used in French and other
// European names on both sides, so "elodie", "Élodie" and "ÉLODIE" all find "Élodie".
const ACCENTS: [string, string][] = [
  ["à", "a"], ["á", "a"], ["â", "a"], ["ä", "a"], ["ã", "a"], ["ç", "c"], ["è", "e"], ["é", "e"], ["ê", "e"], ["ë", "e"],
  ["ì", "i"], ["í", "i"], ["î", "i"], ["ï", "i"], ["ñ", "n"], ["ò", "o"], ["ó", "o"], ["ô", "o"], ["ö", "o"], ["õ", "o"],
  ["ù", "u"], ["ú", "u"], ["û", "u"], ["ü", "u"], ["ÿ", "y"], ["œ", "oe"], ["æ", "ae"], ["ß", "ss"],
];
const UPPER: [string, string][] = ACCENTS.filter(([a]) => a.toUpperCase() !== a && a.toUpperCase().length === 1).map(([a, b]) => [a.toUpperCase(), b]);
function foldSql(expr: string): string {
  return [...UPPER, ...ACCENTS].reduce((e, [from, to]) => `replace(${e}, '${from}', '${to}')`, `lower(${expr})`);
}
export const foldText = (s: string) => s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/œ/g, "oe").replace(/æ/g, "ae").replace(/ß/g, "ss");

export const isProspectFilter = (s: string): s is ProspectFilter => s in FILTER_SQL;

export interface ProspectRow {
  id: string;
  client_id: string;
  client_name: string;
  first_name: string | null;
  last_name: string | null;
  company: string | null;
  email: string | null;
  phone: string | null;
  job_title: string | null;
  sent: number;
  opened: number;
  clicked: number;
  replied: number;
  bounced: number;
  unsubscribed: number;
  interested_at: string | null;
  not_interested_at: string | null;
  calls: number;
  answered: number;
  meetings: number;
  last_contact_at: string | null;
  campaign: string | null;
}

// One row per prospect of ?1 with its aggregates. Each CTE is filtered by client id, so
// nothing from another client can be counted. Without a client id (admin only: the *AllClients
// functions, never clientScope) the filter is dropped; ?1 is then bound to NULL and still referenced.
// "Every client" means every *active* client: an archived client's prospects show only when that client is chosen.
const base = (clientId: string | null) => {
  const only = (col: string) => (clientId === null ? "?1 IS NULL" : `${col} = ?1`);
  return /* sql */ `
WITH e AS (
  SELECT prospect_id,
         count(CASE WHEN type = 'sent' THEN 1 END) AS sent,
         count(CASE WHEN type = 'opened' THEN 1 END) AS opened,
         count(CASE WHEN type = 'clicked' THEN 1 END) AS clicked,
         count(CASE WHEN type = 'replied' THEN 1 END) AS replied,
         max(CASE WHEN type = 'bounced' THEN 1 ELSE 0 END) AS bounced,
         max(CASE WHEN type = 'unsubscribed' THEN 1 ELSE 0 END) AS unsubscribed,
         max(CASE WHEN type = 'interested' THEN occurred_at END) AS interested_at,
         max(CASE WHEN type = 'not_interested' THEN occurred_at END) AS not_interested_at,
         max(occurred_at) AS last_email_at
    FROM email_events WHERE ${only("client_id")} GROUP BY prospect_id
),
k AS (
  SELECT prospect_id, count(*) AS calls, coalesce(sum(answered), 0) AS answered, max(called_at) AS last_call_at
    FROM calls WHERE ${only("client_id")} AND prospect_id IS NOT NULL GROUP BY prospect_id
),
m AS (
  SELECT prospect_id, count(*) AS meetings FROM meetings WHERE ${only("client_id")} AND status <> 'cancelled' GROUP BY prospect_id
),
rows AS (
  SELECT p.id, p.client_id, c.name AS client_name, p.first_name, p.last_name, p.company, p.email, p.phone, p.job_title,
         coalesce(e.sent, 0) AS sent, coalesce(e.opened, 0) AS opened, coalesce(e.clicked, 0) AS clicked,
         coalesce(e.replied, 0) AS replied, coalesce(e.bounced, 0) AS bounced, coalesce(e.unsubscribed, 0) AS unsubscribed,
         e.interested_at, e.not_interested_at,
         coalesce(k.calls, 0) AS calls, coalesce(k.answered, 0) AS answered, coalesce(m.meetings, 0) AS meetings,
         nullif(max(coalesce(e.last_email_at, ''), coalesce(k.last_call_at, '')), '') AS last_contact_at,
         ${foldSql("coalesce(p.first_name, '') || ' ' || coalesce(p.last_name, '') || ' ' || coalesce(p.company, '') || ' ' || coalesce(p.email, '')")} AS haystack
    FROM prospects p
    JOIN clients c ON c.id = p.client_id
    LEFT JOIN e ON e.prospect_id = p.id
    LEFT JOIN k ON k.prospect_id = p.id
    LEFT JOIN m ON m.prospect_id = p.id
   WHERE ${clientId === null ? "?1 IS NULL AND c.status = 'active'" : "p.client_id = ?1"}
)`;
};

export interface ProspectQuery {
  filter?: ProspectFilter;
  search?: string;
  campaignId?: string;
  page?: number; // 1-based
  sort?: ProspectSort; // column title clicked; default: last contact, newest first
  dir?: "asc" | "desc";
}

// Sortable columns: fixed SQL per key (never text from the URL). {d} = ASC or DESC.
// Sorting uses foldSql too: SQLite alone sorts « É » after « Z ».
const SORT_SQL = {
  contact: `${foldSql("coalesce(nullif(last_name, ''), first_name, email)")} COLLATE NOCASE {d}, ${foldSql("first_name")} COLLATE NOCASE {d}`,
  entreprise: `company IS NULL, ${foldSql("company")} COLLATE NOCASE {d}`,
  emails: "sent {d}",
  ouvert: "opened {d}",
  reponse: "replied {d}",
  appels: "calls {d}, answered {d}",
  "dernier-contact": "last_contact_at IS NULL, last_contact_at {d}",
  client: `${foldSql("client_name")} COLLATE NOCASE {d}`,
} as const;
export type ProspectSort = keyof typeof SORT_SQL;
export const isProspectSort = (s: string): s is ProspectSort => s in SORT_SQL;
/** The direction a column starts with on the first click: text A→Z, numbers and dates biggest first. */
export const defaultDir = (sort: ProspectSort): "asc" | "desc" => (sort === "contact" || sort === "entreprise" || sort === "client" ? "asc" : "desc");
/** Reads ?tri= and ?ordre= from a URL: only known columns, "asc" or "desc". */
export function parseSort(params: URLSearchParams): { sort?: ProspectSort; dir?: "asc" | "desc" } {
  const sort = params.get("tri") ?? "";
  if (!isProspectSort(sort)) return {};
  const dir = params.get("ordre");
  return { sort, dir: dir === "asc" || dir === "desc" ? dir : defaultDir(sort) };
}
function orderBy(q: ProspectQuery): string {
  if (!q.sort || !isProspectSort(q.sort)) return "last_contact_at IS NULL, last_contact_at DESC, last_name COLLATE NOCASE";
  const d = (q.dir ?? defaultDir(q.sort)) === "asc" ? "ASC" : "DESC";
  return `${SORT_SQL[q.sort].replaceAll("{d}", d)}, id`;
}

export const PROSPECTS_PER_PAGE = 50;

// Always references ?2 (search) and ?3 (campaign), so the number of bound values never changes.
function where(q: ProspectQuery) {
  const search = foldText((q.search ?? "").trim()).slice(0, 100);
  // "!" escapes LIKE wildcards typed in the search box.
  const like = search ? `%${search.replace(/[!%_]/g, (c) => "!" + c)}%` : "";
  const sql = [
    FILTER_SQL[q.filter ?? "tous"],
    "(?2 = '' OR haystack LIKE ?2 ESCAPE '!')",
    "(?3 IS NULL OR EXISTS (SELECT 1 FROM email_events x WHERE x.client_id = rows.client_id AND x.prospect_id = rows.id AND x.campaign_id = ?3))",
  ].join(" AND ");
  return { sql, params: [like, q.campaignId || null] };
}

// A missing client id must never turn into "every client".
function requireClient(clientId: string): string {
  if (!clientId) throw new Error("client id required");
  return clientId;
}

export function listProspects(db: Db, clientId: string, q: ProspectQuery = {}): Promise<{ rows: ProspectRow[]; total: number }> {
  return list(db, requireClient(clientId), q);
}

/** Admin only: prospects of every active client, each with its client's name. */
export function listProspectsAllClients(db: Db, q: ProspectQuery = {}): Promise<{ rows: ProspectRow[]; total: number }> {
  return list(db, null, q);
}

async function list(db: Db, clientId: string | null, q: ProspectQuery): Promise<{ rows: ProspectRow[]; total: number }> {
  const w = where(q);
  const page = Math.max(1, Math.floor(q.page ?? 1));
  const [list, count] = await Promise.all([
    db
      .prepare(
        `${base(clientId)}
         SELECT rows.*, (SELECT lc.name FROM email_events x
                           LEFT JOIN lemlist_campaigns lc ON lc.client_id = x.client_id AND lc.id = x.campaign_id
                          WHERE x.client_id = rows.client_id AND x.prospect_id = rows.id ORDER BY x.occurred_at DESC LIMIT 1) AS campaign
           FROM rows WHERE ${w.sql}
          ORDER BY ${orderBy(q)}
          LIMIT ?4 OFFSET ?5`,
      )
      .bind(clientId, ...w.params, PROSPECTS_PER_PAGE, (page - 1) * PROSPECTS_PER_PAGE)
      .all<ProspectRow>(),
    db
      .prepare(`${base(clientId)} SELECT count(*) AS n FROM rows WHERE ${w.sql}`)
      .bind(clientId, ...w.params)
      .first<{ n: number }>(),
  ]);
  return { rows: list.results, total: count?.n ?? 0 };
}

/** How many prospects fall in each filter (for the tabs), with the same search and campaign. */
export function prospectCounts(db: Db, clientId: string, q: Omit<ProspectQuery, "filter" | "page"> = {}): Promise<Record<ProspectFilter, number>> {
  return counts(db, requireClient(clientId), q);
}

/** Admin only: the same counts over every active client. */
export function prospectCountsAllClients(db: Db, q: Omit<ProspectQuery, "filter" | "page"> = {}): Promise<Record<ProspectFilter, number>> {
  return counts(db, null, q);
}

async function counts(db: Db, clientId: string | null, q: Omit<ProspectQuery, "filter" | "page">): Promise<Record<ProspectFilter, number>> {
  const w = where({ ...q, filter: "tous" });
  const cols = Object.entries(FILTER_SQL)
    .map(([k, sql]) => `count(CASE WHEN ${sql} THEN 1 END) AS "${k}"`)
    .join(", ");
  const row = await db
    .prepare(`${base(clientId)} SELECT ${cols} FROM rows WHERE ${w.sql}`)
    .bind(clientId, ...w.params)
    .first<Record<ProspectFilter, number>>();
  return row ?? (Object.fromEntries(Object.keys(FILTER_SQL).map((k) => [k, 0])) as Record<ProspectFilter, number>);
}

/** One prospect of one client with its numbers, or null (another client's id gives null). */
export async function getProspect(db: Db, clientId: string, prospectId: string): Promise<ProspectRow | null> {
  return db
    .prepare(`${base(clientId)} SELECT rows.*, NULL AS campaign FROM rows WHERE id = ?2`)
    .bind(requireClient(clientId), prospectId)
    .first<ProspectRow>();
}

/** Status shown for a prospect, most advanced first. */
export function prospectStatus(p: ProspectRow): { text: string; badge: string } {
  if (p.meetings > 0) return { text: "Rendez-vous", badge: "ok" };
  if (p.interested_at && p.interested_at > (p.not_interested_at ?? "")) return { text: "Intéressé", badge: "ok" };
  if (p.not_interested_at) return { text: "Pas intéressé", badge: "danger" };
  if (p.unsubscribed) return { text: "Désinscrit", badge: "danger" };
  if (p.bounced) return { text: "E-mail invalide", badge: "warn" };
  if (p.replied) return { text: "A répondu", badge: "info" };
  if (p.answered) return { text: "Joint par téléphone", badge: "info" };
  if (p.opened) return { text: "A ouvert", badge: "" };
  if (p.sent || p.calls) return { text: "Contacté", badge: "" };
  return { text: "Pas encore contacté", badge: "" };
}
