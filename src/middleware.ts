// Runs before every page: loads the session and enforces who may open which area.
//   /admin/*      -> admins only
//   /commercial/* -> setters only
//   /client/*     -> client users only (or an admin's read-only preview, see src/lib/preview.ts)
// Everything else is public (login, invitation and reset links).
// (Astro also rejects cross-site form posts: security.checkOrigin is on by default.)

import { defineMiddleware } from "astro:middleware";
import { env } from "cloudflare:workers";
import { getSessionUser, HOME, SESSION_COOKIE, type Role } from "./lib/auth.ts";
import { isReadOnlyMethod, previewUser } from "./lib/preview.ts";

const AREA_ROLE: Record<string, Role> = { admin: "admin", commercial: "setter", client: "client" };

const SECURITY_HEADERS: Record<string, string> = {
  "x-content-type-options": "nosniff",
  "referrer-policy": "same-origin",
  "x-frame-options": "DENY",
  "permissions-policy": "camera=(), microphone=(), geolocation=()",
  "x-robots-tag": "noindex, nofollow",
};

export const onRequest = defineMiddleware(async (ctx, next) => {
  const token = ctx.cookies.get(SESSION_COOKIE)?.value ?? "";
  let user = token ? await getSessionUser(env.DB, token) : null;
  const area = ctx.url.pathname.split("/")[1] ?? "";

  // "Voir le tableau de bord": an admin's preview of a client or setter space, read only.
  ctx.locals.preview = null;
  if (user?.role === "admin" && (area === "client" || area === "commercial")) {
    const shown = await previewUser(env.DB, token, area === "client" ? "client" : "setter");
    if (shown) {
      ctx.locals.preview = { adminName: user.name, kind: area === "client" ? "client" : "setter" };
      user = shown;
      if (!isReadOnlyMethod(ctx.request.method)) {
        return new Response(
          '<!doctype html><meta charset="utf-8"><title>Aperçu</title><p style="font-family:sans-serif;padding:24px">Aperçu en lecture seule : rien n\'a été modifié. <a href="javascript:history.back()">Retour</a></p>',
          { status: 403, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", ...SECURITY_HEADERS } },
        );
      }
    }
  }
  ctx.locals.user = user;
  if (ctx.url.pathname === "/") return ctx.redirect(user ? HOME[user.role] : "/connexion");

  const required = AREA_ROLE[area];
  if (area === "compte" && !user) return ctx.redirect("/connexion");
  if (required) {
    if (!user) return ctx.redirect("/connexion");
    if (user.role !== required) return ctx.redirect(HOME[user.role]);
  }

  const res = await next();
  // Copy the response: redirect responses have immutable headers.
  const out = new Response(res.body, res);
  // Private pages must never be cached by a browser or a proxy.
  if (required || area === "compte") out.headers.set("cache-control", "no-store");
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) out.headers.set(k, v);
  return out;
});
