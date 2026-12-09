/// <reference types="astro/client" />

declare namespace App {
  interface Locals {
    /** The logged-in user, set by src/middleware.ts. null on public pages. */
    user: import("./lib/auth.ts").SessionUser | null;
  }
}
