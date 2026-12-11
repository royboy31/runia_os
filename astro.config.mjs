// @ts-check
import { defineConfig } from "astro/config";
import cloudflare from "@astrojs/cloudflare";

export default defineConfig({
  output: "server",
  // Logins live in D1 (src/lib/auth.ts), so Astro sessions stay off. Otherwise the adapter adds a SESSION KV
  // binding without an id, which `wrangler preview` (branch preview builds) rejects.
  session: false,
  adapter: cloudflare(),
});
