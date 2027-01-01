# Runia OS: notes for Claude (and humans)

Runia (lead generation agency, Liège) books sales meetings for its B2B clients with cold email
(Lemlist, one workspace per client) and cold calls by setters (Flunter). Runia OS shows each client
their meetings and results, shows setters their numbers, and gives Runia's admins the billable count.
The full spec is the PRD (Buzz channel "Runia OS"). Interface in **French**; code and comments in English.

## Stack
- Astro 7 (server output) on Cloudflare Workers via `@astrojs/cloudflare`, D1 (SQLite) for data.
- No framework on the client side: server-rendered pages and plain HTML forms.
- Plain SQL migrations in `migrations/` (no ORM). Never edit an applied migration: add a new file.

## Environments (Cloudflare account "Runia OS")
| | Worker | D1 (EU jurisdiction) | Git branch |
|---|---|---|---|
| production | `runia-os` | `runia-os-prod` | `main` |
| preview | `runia-os-preview` | `runia-os-preview` | `develop` (+ preview URL for every other branch) |

Builds run on Cloudflare (Workers Builds, GitHub `royboy31/runia_os`). `npm run build` runs the tests
first, so a failing test blocks the deploy. The preview Worker builds with `CLOUDFLARE_ENV=preview`.
Workflow: branch from `develop` → push → check the preview URL → merge into `develop` → release by
merging `develop` into `main`.

## Commands
- `npm test`: business logic tests (Node's test runner, node:sqlite as D1). Runs anywhere with Node 24.
- `npm run db:migrate:preview` / `npm run db:migrate:production`: apply new migrations. Run them
  **before** merging code that needs them (migrations are not applied by the build).
- `npm run create-admin -- preview "Name" email`: first admin + invitation link. Afterwards, admins
  invite people from the Équipe page.
- Secrets (never in Git): `npx wrangler secret put ENC_KEY` (production) and
  `npx wrangler secret put ENC_KEY --env preview`. Local dev: copy `.dev.vars.example` to `.dev.vars`.
- `npm run types` after changing `wrangler.jsonc` (regenerates `worker-configuration.d.ts`).

## Rules that must not be broken
1. **Client isolation.** Client pages read data only through `clientScope()` (`src/lib/client-scope.ts`),
   which filters every query by the client of the **session** user. Never take a client id from the
   URL, a query string or a form on client pages. Every new `clientScope` method gets a test in
   `tests/isolation.test.ts`.
2. **Attribution first.** A provider event whose client is not certain keeps `client_id = NULL`
   ("À attribuer", admin only). Never guess a client.
3. **Read only.** Runia OS never writes to Lemlist or Flunter.
4. **Counting.** Data read from a provider is unique on its external id (`email_events`:
   `(client_id, external_id)`; `calls`, `meetings`, `follow_ups`: `(source, external_id)`), so
   processing an event twice stores it once. A Lemlist "interested" lead is not a meeting until a setter confirms a booking.
   Qualification and attendance are separate fields; unknown attendance is not a no-show.
5. **Secrets.** Lemlist keys are encrypted with `ENC_KEY` (AES-256-GCM, `src/lib/crypto.ts`); only the
   last 4 characters are ever shown. Passwords: PBKDF2-SHA256, 100 000 iterations (Workers maximum).
   Sessions and one-time links store only the SHA-256 of their token.
6. **No private data outside Cloudflare.** No real prospect data in fixtures, tests, Git or local
   machines. Tests use fake data only.

## Where things are
- `src/middleware.ts`: loads the session, guards `/admin` (admin), `/commercial` (setter), `/client` (client).
- `src/lib/auth.ts`: login, sessions, invitation and reset links.
- `src/lib/preview.ts`: « Voir le tableau de bord » (Admin → client page, Équipe → setter): an admin opens that space in a new tab,
  read only. Stored on the admin's own session (`sessions.preview_client_id` / `preview_setter_id`), applied by the middleware only on
  `/client` and `/commercial` for an active admin; any non-GET request there is refused. A client preview uses a stand-in user
  (`id = 'apercu'`) bound to that client, so `clientScope` isolation is unchanged.
- `src/lib/admin.ts`: clients, users, invitations, Lemlist key, mission timeline (admin pages only).
- `src/lib/client-scope.ts`: everything client pages may read or change.
- `src/lib/lemlist.ts` (read-only API calls) and `src/lib/lemlist-sync.ts` (copies campaigns, leads and
  email activity into D1; cron at :00 and :30 from `src/worker.ts`, or the admin's "Synchroniser" button).
- `src/lib/prospects.ts` (prospects list with per-lead numbers, filters, search, pagination).
- `src/lib/reporting.ts` (tiles, month by month, calls per day), `src/lib/meetings.ts` (meetings,
  client feedback, prospect history, À recontacter / Demandes de mail, À traiter, À attribuer),
  `src/lib/team.ts` (setter numbers, leaderboard, billable count), `src/lib/time.ts` (Brussels time).
- `src/lib/demo.ts`: fictitious demo data for one client, **preview only** (button on the admin client
  page). Everything it creates has `source = 'demo'`.
- `src/lib/mail.ts` (Brevo emails: invitation, reset; off until `BREVO_API_KEY` + `MAIL_FROM` exist) and
  `src/lib/weekly.ts` (Monday client email, also needs `WEEKLY_EMAIL = on`; preview at `/admin/clients/<id>/email-hebdo`).
- `src/lib/flunter.ts` (read-only Flunter API: key check, encrypted key, one-time import of the `FLUNTER_IMPORT_KEY` secret,
  setter ↔ Flunter user, Phase 0 explorer on `/admin/flunter` that shows counts, labels and field structure only).
  API docs: https://api.flunter.com/v1/doc (OpenAPI: /v1/doc.json). No webhooks and **no meetings endpoint**: booked meetings
  go to the CRM, so a meeting must come from a call outcome ("success" group) or a setter's confirmation.
- `src/lib/flunter-sync.ts`: copies calls (date cursor, re-reads the previous day) and open tasks (→ À recontacter) into D1;
  cron at :15 and :45, or "Synchroniser maintenant" on `/admin/flunter`. **Runia uses one Flunter workspace per client**, and the
  API answers for one workspace at a time (`workspaceUuid`, default workspace when omitted): each run lists the workspaces
  (`flunter_workspaces`) and reads them in turn, each with its own cursor, least recently finished first, within the request budget.
  A call belongs to the client its Flunter campaign is linked to, else the client its workspace is linked to
  (`src/lib/flunter-campaigns.ts`; automatic when the workspace or campaign has exactly the name of one active client, otherwise set
  by an admin on `/admin/flunter` or, for the workspace, on the client's page, whose choice is never overwritten; never a "similar" name); without a link, only when its contact's
  email is a prospect email of exactly one active client; otherwise "À attribuer" (retried every run). Callbacks of a linked
  workspace go to its client (`follow_ups.flunter_workspace_id`). Setters are linked to
  Flunter users by the same email, or by hand. Outcome label with "mail" (never a voicemail) → Demandes de mail; "success" group → À traiter,
  where the setter adds the meeting date (`confirmMeeting` copies the booking call's date and summary).
- Allo (the calling tool before Flunter): no import. Guillaume (20/12/2026) chose to start from zero with Flunter, since calls
  can't be tied to a client; the explorer and its key were removed (migration 0017).
- `src/lib/privacy.ts` (delete a client or a prospect forever), `src/lib/health.ts` (`/admin/sante`).
- `src/worker.ts`: Worker entry (Astro's `fetch` + the cron `scheduled` handler: the 15-minute cron alternates Lemlist (:00, :30) and
  Flunter (:15, :45) so each run stays under the Workers Free per-run limits; weekly email Monday mornings, retried hourly 07:00–11:00 UTC).
- `src/lib/*` is plain TypeScript with `.ts` import extensions and no Astro imports, so tests run in
  Node directly. Do not use TypeScript-only runtime syntax there (enums, constructor parameter properties).
- `src/pages/`: French URLs. `src/styles/global.css`: all styles; brand colours are CSS variables at the top.
  Client screens have the components of Guillaume's reference screens (menu icons and counter, four phone tiles, current step, table columns), in our own style.
  On the client's Rendez-vous table, qualification and attendance are set in the row (same `setMeetingFeedback` as the meeting page).
- Campaign filter (Résultats, Cibles): calls, meetings and email requests count for a Lemlist campaign when their prospect has email activity in it.

## Status
Built: Lemlist sync, all client screens (dashboard with « Cibles » per Lemlist campaign, prospects with per-lead numbers, rendez-vous with qualification/attendance and
prospect history, À recontacter / Demandes de mail with CSV, résultats), setter screens (mes chiffres,
classement, À traiter, rendez-vous de demain), admin (clients overview, prospects, rendez-vous + billable count,
classement + goals, À attribuer; meetings added by hand for leads who booked by email, `meetings.added_by`).
Flunter sync built (calls, callbacks, email requests; meetings via À traiter), workspace by workspace, one workspace per client
(Guillaume, 14/12). Setters record the meeting date in À traiter (open with Runia whether that stays the place). Brevo emails are built but off until the key and sender domain exist
(links are shown to the admin meanwhile). Everyone can change their password at `/compte`.
Archived clients keep access to their space (mission over, data stays available); deactivate users to cut access. Archived clients are folded apart on the admin Clients page and
left out of « Tous les clients » in Prospects (shown when chosen); meetings and billing still include them.
Client Rendez-vous: « Calendrier » tab (month grid, Monday first, coloured by `meetingStage`, ?mois=YYYY-MM).
Setter dashboard: status summary of all their meetings (`meetingStage`: à venir, avis attendu, facturables, pas qualifiés, no-show, annulés), click to filter.
Login attempts are limited (5 per email, 20 per IP, 15 min; `login_failures`). Leaderboard points: rule set by an admin on Classement (`settings` table, `getPointsRule`; default 10 per meeting, no bonus).
Client dashboard tiles are clickable: each opens the detail behind its number (`filterMeetings`, ?mois= / ?pris= / ?filtre= on Rendez-vous).
Guillaume's feedback PDF of 24/12/2026 (26 points, branch `feature/guillaume-feedback`, migration 0018, `tests/feedback.test.ts`):
custom periods everywhere a month was chosen (`customRange`, ?du=&au=); admin home « Activité des commerciaux » (same `setterStats` as Classement);
setter note on a confirmed meeting (`meetings.setter_note`, shown to the client), no time zone field (Brussels); setters correct their own
meetings until the client gives its verdict (`correctOwnMeeting`); confirmation call result on « Rendez-vous de demain » (`meetings.confirmation`,
setters and admins only, cleared when the meeting moves); « Mes rappels » from the Flunter task's assigned user (`follow_ups.flunter_user_id`,
filled at the next sync); sortable prospect columns (?tri=&ordre=, `SORT_SQL`); À traiter filters and lead history (?historique=);
tables marked `.cards` turn into cards on phones (cells need `data-label`; `td.stack` for a cell with several lines, `td.full` for a full-width cell): every table of the client, setter and admin spaces. The CSV export of À recontacter / Demandes de mail takes the page's search and date filter (`filterFollowUps` in `meetings.ts`, used by both).
Daily health check (Roy, 25/12; migration 0019, `health_checks`): `dailyHealth` runs after the first Lemlist cron run from 07:00 in Brussels (`isDailyCheckHour`), once per Brussels day; history on `/admin/sante`;
admins get an email only when something automatic is broken (`danger`) and Brevo is on. Waiting items (calls to attribute, late feedback, no Lemlist key) are `warn`, never emailed.
The email a lead replied to (no. 16): `src/lib/lemlist-inbox.ts` reads it live from the client's Lemlist account when a setter opens an email lead's history in À traiter
(`GET /api/leads/{email}?version=v2` for the contact id, then `GET /api/inbox/{contactId}`), shows the reply and the email sent just before it, and stores nothing
(no key on branch previews: a note is shown instead). Guillaume's answers (31/12 and 02/01): no. 21 as built (date and time, moved or cancelled, never the client's feedback); no. 23: the client sees only « Confirmé »
(not « Confirmé par téléphone », never « Pas joint » / « À déplacer ») and keeps the « Déplacé » badge on a moved meeting. Where the status badge already says « Confirmé » it is not shown twice.
Local check without real data: `CLOUDFLARE_ENV=preview npx astro build`, then `npx wrangler dev --persist-to .wrangler/state` (`astro dev` cannot start workerd on this PC).
Workers Free limits each run to 50 subrequests: `MAX_PAGES_PER_RUN` in `lemlist-sync.ts` can go up on
Workers Paid.
