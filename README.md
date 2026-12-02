# CleanConnect USA

Clean smarter. Work better. Grow together.

- `public/index.html` — sales website (EN / PT / ES)
- `public/app/index.html` — the CleanConnect app (demo mode when opened outside Claude: data stays on the device, AI is off)

Deploy: Render static site, publish directory `public`, no build command.

Next step to go live for paying customers: backend (auth, database, Stripe subscriptions, AI API key) so data syncs between owner and employees.

## Admin & ads API

- `server.js` — Node API (Render web service `cleanconnect-api`): site ads (photo / video / YouTube), site settings, sales leads, media uploads. Postgres via `DATABASE_URL`.
- `public/admin/` — admin panel (password = `ADMIN_PASSWORD` env var on the API service).
- Env vars: `ADMIN_PASSWORD`, `TOKEN_SECRET`, `DATABASE_URL`, `ALLOWED_ORIGINS`.
