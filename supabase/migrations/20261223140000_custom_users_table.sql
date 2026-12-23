-- Custom user accounts (no Supabase Auth): users live in public.users,
-- passwords are bcrypt hashes (pgcrypto), e-mail confirmation / password
-- reset use hashed tokens, and sessions are opaque tokens hashed at rest.
-- All access goes through the `auth` Edge Function with the service role;
-- RLS is enabled with no policies, so the Data API cannot read these tables.

drop trigger if exists on_auth_user_created on auth.users;
drop trigger if exists profiles_set_updated_at on public.profiles;
drop function if exists public.handle_new_user();
drop function if exists public.set_updated_at();
drop table if exists public.profiles cascade;

-- pgcrypto is installed in the `extensions` schema on Supabase; the
-- password helpers below qualify it explicitly.
create extension if not exists pgcrypto;

create table public.users (
  id uuid primary key default gen_random_uuid(),
  email text not null unique check (email = lower(email)),
  password_hash text not null,
  display_name text,
  email_verified_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table public.auth_tokens (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.users(id) on delete cascade,
  kind text not null check (kind in ('confirm', 'reset')),
  token_hash text not null unique,
  redirect_origin text,
  expires_at timestamptz not null,
  used_at timestamptz,
  created_at timestamptz not null default now()
);

create table public.sessions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.users(id) on delete cascade,
  token_hash text not null unique,
  expires_at timestamptz not null,
  created_at timestamptz not null default now()
);

alter table public.users enable row level security;
alter table public.auth_tokens enable row level security;
alter table public.sessions enable row level security;

create or replace function public.touch_updated_at()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

drop trigger if exists users_set_updated_at on public.users;
create trigger users_set_updated_at
  before update on public.users
  for each row execute procedure public.touch_updated_at();

create or replace function public.hash_password(pw text)
returns text
language sql
security definer
set search_path = public
as $$
  select extensions.crypt(pw, extensions.gen_salt('bf'));
$$;

create or replace function public.verify_password(pw text, hash text)
returns boolean
language sql
security definer
set search_path = public
as $$
  select hash is not null and extensions.crypt(pw, hash) = hash;
$$;

revoke all on function public.hash_password(text) from public, anon, authenticated;
revoke all on function public.verify_password(text, text) from public, anon, authenticated;
revoke all on function public.touch_updated_at() from public, anon, authenticated;
grant execute on function public.hash_password(text) to service_role;
grant execute on function public.verify_password(text, text) to service_role;
