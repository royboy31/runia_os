import type { APIRoute } from "astro";
import { env } from "cloudflare:workers";
import { SESSION_COOKIE } from "../../lib/auth.ts";
import { endPreview, PreviewError, startPreview, type PreviewKind } from "../../lib/preview.ts";

// "Voir le tableau de bord" (opened in a new tab) and "Fermer l'aperçu". POST only; admins only (middleware + startPreview).
export const POST: APIRoute = async ({ request, cookies, redirect }) => {
  const form = await request.formData();
  const token = cookies.get(SESSION_COOKIE)?.value ?? "";
  const kind: PreviewKind = form.get("kind") === "setter" ? "setter" : "client";
  try {
    if (form.get("action") === "end") {
      await endPreview(env.DB, token, kind);
      return redirect("/admin", 303);
    }
    return redirect(await startPreview(env.DB, token, kind, String(form.get("id") ?? "")), 303);
  } catch (e) {
    if (!(e instanceof PreviewError)) throw e;
    return new Response(e.message, { status: 400, headers: { "content-type": "text/plain; charset=utf-8" } });
  }
};
