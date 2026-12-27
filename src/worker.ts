// Worker entry point: Astro serves every page (fetch), and the cron triggers in wrangler.jsonc run
// the syncs and the weekly client email (Monday mornings, retried hourly; sent once per client and week).
// The 15-minute cron takes turns: Lemlist at :00 and :30, Flunter at :15 and :45, so each run stays
// within the Workers Free limits per invocation (subrequests and D1 queries).

import { handle } from "@astrojs/cloudflare/handler";
import { syncAllLemlist } from "./lib/lemlist-sync.ts";
import { syncFlunter } from "./lib/flunter-sync.ts";
import { dailyHealth } from "./lib/health.ts";
import { mailConfig } from "./lib/mail.ts";
import { sendWeeklyEmails } from "./lib/weekly.ts";

const WEEKLY_CRON = "0 7-11 * * MON";
const DAILY_CHECK_FROM_UTC = 6; // 07:00 or 08:00 in Brussels

/** Which sync a run of the 15-minute cron does. */
const syncFor = (scheduledTime: number): "lemlist" | "flunter" => (new Date(scheduledTime).getUTCMinutes() % 30 >= 15 ? "flunter" : "lemlist");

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
    if (syncFor(controller.scheduledTime) === "flunter") {
      ctx.waitUntil(
        syncFlunter(env.DB, env.ENC_KEY).then(
          (r) => console.log("flunter sync", JSON.stringify(r)),
          (e) => console.error("flunter sync failed", e instanceof Error ? e.message : e),
        ),
      );
      return;
    }
    ctx.waitUntil(
      syncAllLemlist(env.DB, env.ENC_KEY)
        .then(
          (results) => console.log("lemlist sync", JSON.stringify(results)),
          (e) => console.error("lemlist sync failed", e instanceof Error ? e.message : e),
        )
        // Daily health check: at the first Lemlist run from 06:00 UTC, once per day (stored, so later runs do nothing).
        .then(() => (new Date(controller.scheduledTime).getUTCHours() >= DAILY_CHECK_FROM_UTC ? dailyHealth(env.DB, mailConfig(env), env.APP_URL) : null))
        .then(
          (c) => c && console.log("daily health check", c.level, c.problems.length),
          (e) => console.error("daily health check failed", e instanceof Error ? e.message : e),
        ),
    );
  },
} satisfies ExportedHandler<Env>;
