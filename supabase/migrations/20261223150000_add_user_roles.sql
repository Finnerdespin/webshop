-- Roles: every account is either 'owner' (shop admin) or 'member'
-- (customer). Default is member; the earliest account is backfilled
-- to owner so the shop always starts with one. The backend also
-- promotes the first signup to owner when no owner exists yet, and
-- refuses to demote the last owner (see server/index.js).

alter table public.users
  add column if not exists role text not null default 'member'
  check (role in ('owner', 'member'));

update public.users
set role = 'owner'
where id = (
  select id from public.users order by created_at asc limit 1
);
