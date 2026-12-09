# Runia OS

Client, setter and admin spaces for Runia: meetings, calls (Flunter) and email campaigns (Lemlist).
Astro on Cloudflare Workers + D1 (EU). Interface in French.

- Production: https://runia-os.runia-os.workers.dev (branch `main`)
- Preview: https://runia-os-preview.runia-os.workers.dev (branch `develop`)

Start with [CLAUDE.md](CLAUDE.md): environments, commands and the rules that keep client data isolated.

```bash
npm install
npm test                     # business logic tests (Node 24)
npm run db:migrate:preview   # apply migrations to the preview database
npm run create-admin -- preview "Your name" you@example.com
```
