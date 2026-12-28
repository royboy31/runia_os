// CSV export of the client's "À recontacter" / "Demandes de mail" lists (session client only), with the page's filter.
import type { APIRoute } from "astro";
import { env } from "cloudflare:workers";
import { clientScope } from "../../../lib/client-scope.ts";
import { toCsv } from "../../../lib/csv.ts";
import { filterFollowUps } from "../../../lib/meetings.ts";

const LISTS = { "a-recontacter": "callback", "demandes-de-mail": "email_request" } as const;

export const GET: APIRoute = async ({ params, locals, url }) => {
  const kind = LISTS[params.list as keyof typeof LISTS];
  if (!kind) return new Response("Page introuvable", { status: 404 });
  const scope = clientScope(env.DB, locals.user);
  if (!(await scope.client())) return new Response("Cet espace client n'est plus actif.", { status: 403 });
  const { rows } = filterFollowUps(await scope.followUps(kind), kind, url.searchParams);
  const header = ["Prénom", "Nom", "Entreprise", "Téléphone", "E-mail", ...(kind === "callback" ? ["À rappeler vers"] : []), "Raison", "Noté le"];
  const body = toCsv(
    header,
    rows.map((r) => [r.first_name, r.last_name, r.company, r.phone, r.email, ...(kind === "callback" ? [r.due_date] : []), r.reason, r.created_at.slice(0, 10)]),
  );
  return new Response(body, {
    headers: {
      "content-type": "text/csv; charset=utf-8",
      "content-disposition": `attachment; filename="${params.list}-${new Date().toISOString().slice(0, 10)}.csv"`,
    },
  });
};
