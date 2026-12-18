/// <reference types="astro/client" />

declare namespace App {
  interface Locals {
    /** The logged-in user, set by src/middleware.ts. null on public pages. */
    user: import("./lib/auth.ts").SessionUser | null;
    /** Set on /client and /commercial when an admin is previewing that space (read only). `user` is then the person shown. */
    preview: { adminName: string; kind: import("./lib/preview.ts").PreviewKind } | null;
  }
}

// Optional email settings (absent until Brevo is set up): secret BREVO_API_KEY, vars MAIL_FROM / MAIL_FROM_NAME.
declare namespace Cloudflare {
  interface Env {
    BREVO_API_KEY?: string;
    MAIL_FROM?: string;
    MAIL_FROM_NAME?: string;
    /** Optional secret: a Flunter key handed over by runia-connect. Imported (checked + encrypted into D1) once, when no key is stored yet. */
    FLUNTER_IMPORT_KEY?: string;
  }
}
