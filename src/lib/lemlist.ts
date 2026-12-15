// Lemlist API (read only). Runia OS never writes to Lemlist: only GET requests live here.

const BASE = "https://api.lemlist.com/api";

export interface LemlistTeam {
  teamName: string;
}

export class LemlistError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

/** One read-only GET. Throws a LemlistError with a French message. */
export async function lemlistGet<T>(key: string, path: string, fetchFn: typeof fetch = fetch): Promise<T> {
  let res: Response;
  try {
    res = await fetchFn(BASE + path, {
      method: "GET",
      headers: { authorization: `Basic ${btoa(`:${key}`)}`, accept: "application/json" },
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    throw new LemlistError("Lemlist ne répond pas. Réessaie dans un instant.", 0);
  }
  if (res.status === 401 || res.status === 403) throw new LemlistError("Lemlist a refusé cette clé API.", res.status);
  if (res.status === 429) throw new LemlistError("Lemlist limite le nombre de requêtes : la suite sera lue au prochain passage.", 429);
  if (!res.ok) throw new LemlistError(`Lemlist a répondu par une erreur (HTTP ${res.status}).`, res.status);
  return (await res.json()) as T;
}

/** Checks a key with a read-only call (GET /api/team). */
export async function checkLemlistKey(key: string, fetchFn: typeof fetch = fetch): Promise<LemlistTeam> {
  const team = await lemlistGet<{ name?: string }>(key, "/team", fetchFn);
  return { teamName: team.name || "Lemlist" };
}

export interface LemlistCampaign {
  _id: string;
  name: string;
  status?: string;
}

export const CAMPAIGN_PAGE_SIZE = 100;

/** One page of the account's campaigns, whatever their status (running, paused, ended, draft...). */
export async function fetchCampaigns(key: string, offset = 0, fetchFn: typeof fetch = fetch): Promise<LemlistCampaign[]> {
  const body = await lemlistGet<LemlistCampaign[] | { campaigns: LemlistCampaign[] }>(
    key,
    `/campaigns?limit=${CAMPAIGN_PAGE_SIZE}&offset=${offset}`,
    fetchFn,
  );
  return Array.isArray(body) ? body : body.campaigns ?? [];
}

/** Lemlist's own numbers for one campaign, as its "Performance" page shows them. */
export interface LemlistCampaignStats {
  leads_total: number;
  leads_reached: number;
  leads_opened: number;
  leads_interacted: number;
  leads_answered: number;
  leads_interested: number;
  leads_not_interested: number;
  leads_unsubscribed: number;
  messages_sent: number;
  messages_bounced: number;
}

const STATS_FIELDS: Record<keyof LemlistCampaignStats, string> = {
  leads_total: "nbLeads",
  leads_reached: "nbLeadsReached",
  leads_opened: "nbLeadsOpened",
  leads_interacted: "nbLeadsInteracted",
  leads_answered: "nbLeadsAnswered",
  leads_interested: "nbLeadsInterested",
  leads_not_interested: "nbLeadsNotInterested",
  leads_unsubscribed: "nbLeadsUnsubscribed",
  messages_sent: "messagesSent",
  messages_bounced: "messagesBounced",
};

/** Since this date: "the whole life of the campaign" (Lemlist requires a period). */
export const STATS_FROM = "2020-01-01T00:00:00.000Z";

/** GET /api/v2/campaigns/{id}/stats over the whole life of the campaign. */
export async function fetchCampaignStats(
  key: string,
  campaignId: string,
  fetchFn: typeof fetch = fetch,
  now: Date = new Date(),
): Promise<LemlistCampaignStats> {
  const q = new URLSearchParams({ startDate: STATS_FROM, endDate: now.toISOString() });
  const body = await lemlistGet<Record<string, unknown>>(key, `/v2/campaigns/${encodeURIComponent(campaignId)}/stats?${q}`, fetchFn);
  const out = {} as LemlistCampaignStats;
  for (const [k, field] of Object.entries(STATS_FIELDS) as [keyof LemlistCampaignStats, string][]) {
    const v = Number(body?.[field]);
    out[k] = Number.isFinite(v) && v >= 0 ? Math.round(v) : 0;
  }
  return out;
}

/** The fields of a Lemlist activity that Runia OS reads. Everything else is ignored. */
export interface LemlistActivity {
  _id: string;
  type: string;
  createdAt: string;
  bot?: boolean;
  leadId?: string;
  campaignId?: string;
  sequenceStep?: number;
  leadFirstName?: string;
  leadLastName?: string;
  leadEmail?: string;
  leadCompanyName?: string;
  leadPhone?: string;
  firstName?: string;
  lastName?: string;
  email?: string;
  companyName?: string;
  phone?: string;
  jobTitle?: string;
}

export const ACTIVITY_PAGE_SIZE = 100;

/** The activity feed, newest first (checked on a real account, Phase 0). */
export function fetchActivities(key: string, offset: number, fetchFn: typeof fetch = fetch): Promise<LemlistActivity[]> {
  return lemlistGet<LemlistActivity[]>(key, `/activities?limit=${ACTIVITY_PAGE_SIZE}&offset=${offset}`, fetchFn);
}

/** Lemlist activity type -> Runia OS email event type. Types not listed are not stored. */
export const ACTIVITY_TYPES: Record<string, string> = {
  emailsSent: "sent",
  emailsOpened: "opened",
  emailsClicked: "clicked",
  emailsReplied: "replied",
  emailsBounced: "bounced",
  emailsInterested: "interested",
  manualInterested: "interested",
  emailsNotInterested: "not_interested",
  manualNotInterested: "not_interested",
  emailsUnsubscribed: "unsubscribed",
  variableUnsubscribed: "unsubscribed",
};
