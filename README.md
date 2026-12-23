# Webshop

A simple webshop, built step by step. This version is the **account system**: sign up, e-mail confirmation, log in/out, password reset and change, and an editable display name.

Accounts do **not** use Supabase Auth. Users live in a custom `public.users` table in Supabase Postgres (bcrypt password hashes via pgcrypto, hashed confirmation/reset/session tokens). Everything — site + account API — runs as one Node service on **Render** (`server/index.js`), and e-mail is sent with Resend from `noreply@webshop.finnrijnhout.com`. No secrets live in Supabase or in the frontend; they are Render environment variables.

## Run locally

```bash
npm install
DATABASE_URL="<supabase pooler url>" RESEND_API_KEY="<resend key>" node server/index.js
# open http://localhost:3000
```

## Deploy on Render

This repo ships a `render.yaml` Blueprint (web service `webshop`): build `npm install`, start `node server/index.js`, health check `/api/health`. Or create the web service manually with those commands, Root Directory left blank (the `package.json` lives at the repo root; the server code is in `server/`).

### Render environment variables

Set these under **Render → your service → Environment**. `PORT` is provided by Render automatically — don't set it.

| Key | Value |
| --- | --- |
| `DATABASE_URL` | Supabase session-pooler connection string: `postgresql://postgres.tgyvkchyzyxfcmbggdmy:<database-password>@aws-1-eu-west-1.pooler.supabase.com:5432/postgres` |
| `RESEND_API_KEY` | Your Resend API key (server-only — never put it in frontend code or commit it) |
| `NODE_ENV` | `production` (optional; already in `render.yaml`) |

## Supabase

Supabase is used as the Postgres database only (project `Webshop`, `tgyvkchyzyxfcmbggdmy`, EU West 1):

- `20261223130000_create_profiles_account_system.sql` — first iteration (Supabase Auth + `profiles`); superseded below.
- `20261223140000_custom_users_table.sql` — drops that setup and creates `public.users`, `public.auth_tokens`, `public.sessions` (RLS enabled, no policies — only the Render backend connects, as the Postgres owner), plus `hash_password` / `verify_password` helpers.

The Render backend (`server/index.js`) implements signup, login, resend-confirmation, forgot/reset, e-mail confirm redirect, `me`, profile update, change-password and logout under `/api/auth/*`, sending mail via the Resend API.
