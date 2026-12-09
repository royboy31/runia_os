// Lemlist API (read only). Runia OS never writes to Lemlist.

export interface LemlistTeam {
  teamName: string;
}

/** Checks a key with a read-only call (GET /api/team). Throws a French message on failure. */
export async function checkLemlistKey(key: string, fetchFn: typeof fetch = fetch): Promise<LemlistTeam> {
  let res: Response;
  try {
    res = await fetchFn("https://api.lemlist.com/api/team", {
      headers: { authorization: `Basic ${btoa(`:${key}`)}`, accept: "application/json" },
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    throw new Error("Lemlist ne répond pas. Réessaie dans un instant.");
  }
  if (res.status === 401 || res.status === 403) throw new Error("Lemlist a refusé cette clé API.");
  if (!res.ok) throw new Error(`Lemlist a répondu par une erreur (HTTP ${res.status}).`);
  const team = (await res.json()) as { name?: string };
  return { teamName: team.name || "Lemlist" };
}
