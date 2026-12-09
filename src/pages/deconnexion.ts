import type { APIRoute } from "astro";
import { env } from "cloudflare:workers";
import { logout, SESSION_COOKIE } from "../lib/auth.ts";
import { clearSessionCookie } from "../lib/http.ts";

// POST only (a link or an image cannot log someone out).
export const POST: APIRoute = async ({ cookies, redirect }) => {
  await logout(env.DB, cookies.get(SESSION_COOKIE)?.value ?? "");
  clearSessionCookie(cookies);
  return redirect("/connexion", 303);
};
