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
4. **Counting.** Provider events are unique on `(provider, external_id)`, so processing an event twice
   stores it once. A Lemlist "interested" lead is not a meeting until a setter confirms a booking.
   Qualification and attendance are separate fields; unknown attendance is not a no-show.
5. **Secrets.** Lemlist keys are encrypted with `ENC_KEY` (AES-256-GCM, `src/lib/crypto.ts`); only the
   last 4 characters are ever shown. Passwords: PBKDF2-SHA256, 100 000 iterations (Workers maximum).
   Sessions and one-time links store only the SHA-256 of their token.
6. **No private data outside Cloudflare.** No real prospect data in fixtures, tests, Git or local
   machines. Tests use fake data only.

## Where things are
- `src/middleware.ts`: loads the session, guards `/admin` (admin), `/commercial` (setter), `/client` (client).
- `src/lib/auth.ts`: login, sessions, invitation and reset links.
- `src/lib/admin.ts`: clients, users, invitations, Lemlist key, mission timeline (admin pages only).
- `src/lib/client-scope.ts`: everything client pages may read.
- `src/lib/*` is plain TypeScript with `.ts` import extensions and no Astro imports, so tests run in
  Node directly. Do not use TypeScript-only runtime syntax there (enums, constructor parameter properties).
- `src/pages/`: French URLs. `src/styles/global.css`: all styles; brand colours are CSS variables at the top.

## Not built yet (next blocks of the PRD)
Lemlist sync and "À traiter", Flunter calls and "À attribuer" (after Phase 0), meetings with
qualification/attendance, À recontacter / Demandes de mail with CSV export, results, setter numbers
and leaderboard, billable count, Brevo emails (invitations and resets are copied links until then),
login rate limiting.
