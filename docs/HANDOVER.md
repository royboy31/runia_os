# Runia OS: going live and handing over

Checklist for the first production release and for handing the tool to Runia. Tick in order.

## 1. Decisions Runia still has to take
- [ ] Leaderboard points: how many points per meeting (and per billable meeting?). Today `POINTS_PER_MEETING = 10` in `src/lib/team.ts`.
- [ ] Do setters see each other's numbers (Classement), or only their own?
- [ ] Does the client see which setter booked each meeting (name shown on the rendez-vous pages)?
- [ ] Weekly client email: yes or no, and its wording (preview: admin › client › « E-mail de la semaine »).
- [ ] Domain (e.g. `os.runia.be`) and brand colours (CSS variables at the top of `src/styles/global.css`).
- [x] What clients that are archived still see: everything, read-only in practice (contacts, rendez-vous, résultats, exports), as Roy asked at the kickoff (08/12). To cut access, deactivate the client's users.
- [ ] Data retention: how long after a mission ends Runia deletes a client's data (admin › client › archive, then « Supprimer définitivement »).
- [ ] Privacy page `/confidentialite`: Runia's legal name, address and contact email; check the wording (Runia's role for prospect data: data processor for its clients?).

## 2. Email (Brevo)
- [ ] Brevo account owned by Runia; sender domain `runia.be` authenticated (SPF, DKIM, DMARC records in Runia's DNS).
- [ ] Key sent through runia-connect (never by chat), then:
  `npx wrangler secret put BREVO_API_KEY --env preview` (test first), later without `--env` for production.
- [ ] Add `MAIL_FROM` (e.g. `no-reply@runia.be`) to `vars` in `wrangler.jsonc` for both environments.
- [ ] On preview: invite a test user (email should arrive), use « Mot de passe oublié », send the weekly test email to yourself.
- [ ] If Runia wants the weekly email: set `WEEKLY_EMAIL` to `"on"` in `wrangler.jsonc`.

## 3. Flunter
- [x] Phase 0 with Guillaume's key (read-only): call, contact, user and task shapes. No meetings endpoint, no meeting date.
- [ ] Map each setter to their Flunter user (automatic when the email is the same; otherwise admin › Flunter).
- [x] Build the sync (fills `calls`, `follow_ups`; unknown client → « À attribuer »; meetings confirmed in « À traiter »).
- [ ] Runia: use one Flunter campaign per client, with exactly the client's name in Runia OS: it is then linked automatically. Any other name: link it by hand (admin › Flunter › Campagnes). Without a link, a call is attributed only by the prospect's email; confirm the fallback for meeting dates (setter in « À traiter »).

## 4. Production release
- [ ] `npm run db:migrate:production` (migrations 0001 to the latest), **before** merging.
- [ ] `npx wrangler secret put ENC_KEY` for production (new random key, not the preview one).
- [ ] Merge `develop` into `main`; check the `runia-os` Worker deployment.
- [ ] `npm run create-admin -- production "Roy" <email>` and send the link through a private channel.
- [ ] Custom domain on the `runia-os` Worker; update `APP_URL` in `wrangler.jsonc`.
- [ ] Add each real client: Lemlist key (via runia-connect), invite its users, tick the mission steps.
- [ ] Remove the « Perel Web Studio » test client and its data from preview when no longer needed.

## 5. Access and ownership
- [ ] Roy (roy@perelweb.studio) invited to the Cloudflare account « Runia OS » as Super Administrator.
- [ ] GitHub repo `royboy31/runia_os`: Runia's people added; branch protection on `main`.
- [ ] Rotate any key that was ever pasted in a chat.
- [ ] Workers Paid ($5/month) if many clients: raises the 50-subrequest limit, then raise
  `MAX_PAGES_PER_RUN` in `src/lib/lemlist-sync.ts`.

## 6. Guides to hand over
- Admin: add a client, Lemlist key, invite users, À attribuer, Corriger a meeting, billable count.
- Setter: À traiter (confirm only real bookings), Rendez-vous de demain (call the day before), Mes chiffres.
- Client: dashboard, give an opinion on each past meeting (qualifié / honoré), exports.
