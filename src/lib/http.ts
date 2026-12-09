// Helpers for Astro pages (not used by the tested business logic).

import type { AstroCookies } from "astro";
import { SESSION_COOKIE, SESSION_TTL_MS } from "./auth.ts";

export function setSessionCookie(cookies: AstroCookies, url: URL, token: string): void {
  cookies.set(SESSION_COOKIE, token, {
    path: "/",
    httpOnly: true,
    secure: url.protocol === "https:",
    sameSite: "lax",
    maxAge: Math.floor(SESSION_TTL_MS / 1000),
  });
}

export function clearSessionCookie(cookies: AstroCookies): void {
  cookies.delete(SESSION_COOKIE, { path: "/" });
}

/** Reads a form field as a trimmed string ("" when missing). */
export const field = (form: FormData, name: string): string => String(form.get(name) ?? "").trim();

/** "2026-12-09T13:05:00Z" -> "9 déc. 2026" (Brussels time). */
export function frDate(iso: string | null | undefined): string {
  if (!iso) return "—";
  const d = new Date(iso.length === 10 ? `${iso}T12:00:00Z` : iso);
  return d.toLocaleDateString("fr-BE", { day: "numeric", month: "short", year: "numeric", timeZone: "Europe/Brussels" });
}
