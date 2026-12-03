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

## Password recovery by email
Set on the API service: `BREVO_API_KEY` (or `RESEND_API_KEY`) and `MAIL_FROM` (a sender address verified with that provider). Optional `SITE_URL` (default https://cleanconnect-usa.onrender.com). Until these are set, "Forgot password" tells people to use WhatsApp support.

## Marketing Studio IA (admin → /admin/marketing/)
Variables on the API service (Render → cleanconnect-api → Environment):
- `OPENAI_API_KEY` — marketing chat, captions, campaigns and images (spend tracked against a monthly limit set in the Studio).
- `META_APP_ID`, `META_APP_SECRET` — official Meta app (Business type, Facebook Login for Business + Instagram). Add the redirect URI shown in the Studio (`https://<api>/api/mkt/meta/callback`) to *Valid OAuth Redirect URIs*.
- Optional: `MKT_ENC_KEY` (key used to encrypt Meta tokens; defaults to TOKEN_SECRET), `META_GRAPH_VERSION` (default v23.0), `PUBLIC_API_URL` (defaults to RENDER_EXTERNAL_URL).
Scheduled posts are published by the API server itself every 30 s, with up to 3 tries and no duplicate posts per account.
