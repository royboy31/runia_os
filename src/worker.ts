// Worker entry point: Astro serves every page (fetch), and the cron triggers in wrangler.jsonc run
// the Lemlist sync (every 30 minutes) and the weekly client email (Monday mornings, retried hourly; sent once per client and week). Flunter joins here after Phase 0.

import { handle } from "@astrojs/cloudflare/handler";
import { syncAllLemlist } from "./lib/lemlist-sync.ts";
import { mailConfig } from "./lib/mail.ts";
import { sendWeeklyEmails } from "./lib/weekly.ts";

const WEEKLY_CRON = "0 7-11 * * MON";

export default {
  fetch: handle,
  async scheduled(controller, env, ctx) {
    if (controller.cron === WEEKLY_CRON) {
      const cfg = mailConfig(env);
      if (!cfg || String(env.WEEKLY_EMAIL) !== "on") return console.log("weekly email off");
      ctx.waitUntil(
        sendWeeklyEmails(env.DB, cfg, env.APP_URL).then(
          (r) => console.log("weekly email", JSON.stringify(r)),
          (e) => console.error("weekly email failed", e instanceof Error ? e.message : e),
        ),
      );
      return;
    }
    ctx.waitUntil(
      syncAllLemlist(env.DB, env.ENC_KEY).then(
        (results) => console.log("lemlist sync", JSON.stringify(results)),
        (e) => console.error("lemlist sync failed", e instanceof Error ? e.message : e),
      ),
    );
  },
} satisfies ExportedHandler<Env>;
