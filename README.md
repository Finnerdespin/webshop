# Webshop

A simple webshop, built step by step. This first version is the **account system**: sign up, log in, password reset, and an editable display name — backed by Supabase Auth and a `profiles` table with row level security.

## Run locally

```bash
python3 -m http.server 3000
# open http://localhost:3000
```

Port `3000` matches the Supabase project's default Site URL. If you use another port or domain, add it under **Authentication → URL Configuration → Redirect URLs** in the Supabase dashboard (e.g. `http://localhost:3000/**`).

## Supabase

- Project: `Webshop` (`tgyvkchyzyxfcmbggdmy`, EU West 1) — see `config.js` for the public URL + publishable key (safe to embed; RLS does the protecting).
- Schema (already applied): `supabase/migrations/20261223130000_create_profiles_account_system.sql` creates `public.profiles` (one private row per user: `id`, `display_name`, timestamps), owner-only RLS policies, and a trigger that creates a profile when a user signs up.
- Email confirmation and other auth settings live in the dashboard under **Authentication**; sign-up messages in the UI adapt to whether confirmation is on.
