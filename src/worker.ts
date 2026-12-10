// Worker entry point: Astro serves every page (fetch), and the cron trigger in wrangler.jsonc
// runs the Lemlist sync (scheduled). Flunter joins here after Phase 0.

import { handle } from "@astrojs/cloudflare/handler";
import { syncAllLemlist } from "./lib/lemlist-sync.ts";

export default {
  fetch: handle,
  async scheduled(_controller, env, ctx) {
    ctx.waitUntil(
      syncAllLemlist(env.DB, env.ENC_KEY).then(
        (results) => console.log("lemlist sync", JSON.stringify(results)),
        (e) => console.error("lemlist sync failed", e instanceof Error ? e.message : e),
      ),
    );
  },
} satisfies ExportedHandler<Env>;
