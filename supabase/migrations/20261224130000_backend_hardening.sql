-- Backend hardening: fulfilment/payment split, normalised filament stock
-- with movement ledger, audit log, rate limiting, idempotency, catalogue
-- archiving, print estimates, model-file hashes and supporting indexes.
-- Legacy orders.status (pending/paid/cancelled) is kept in sync by the
-- backend during the transition so existing clients keep working.

-- ---------- products / variants: estimates + archiving ----------
alter table public.products
  add column if not exists estimated_minutes int not null default 0 check (estimated_minutes >= 0),
  add column if not exists archived_at timestamptz;

alter table public.product_variants
  add column if not exists archived_at timestamptz;

-- ---------- product files: content hash for ETag caching ----------
alter table public.product_files
  add column if not exists file_sha256 text,
  add column if not exists file_size_bytes int;

update public.product_files
set file_sha256 = encode(sha256(file_data), 'hex'),
    file_size_bytes = octet_length(file_data)
where file_sha256 is null;

-- ---------- orders: fulfilment/payment split, timestamps, idempotency ----------
alter table public.orders
  add column if not exists fulfilment_status text not null default 'queued',
  add column if not exists payment_status text not null default 'unpaid',
  add column if not exists estimated_minutes int not null default 0 check (estimated_minutes >= 0),
  add column if not exists idempotency_key text,
  add column if not exists printing_started_at timestamptz,
  add column if not exists ready_at timestamptz,
  add column if not exists collected_at timestamptz,
  add column if not exists paid_at timestamptz,
  add column if not exists cancelled_at timestamptz,
  add column if not exists waived_at timestamptz;

alter table public.orders
  drop constraint if exists orders_fulfilment_status_check,
  add constraint orders_fulfilment_status_check
    check (fulfilment_status in ('queued', 'printing', 'ready', 'collected', 'cancelled')),
  drop constraint if exists orders_payment_status_check,
  add constraint orders_payment_status_check
    check (payment_status in ('unpaid', 'paid', 'waived'));

update public.orders o
set fulfilment_status = case when o.status = 'cancelled' then 'cancelled' else 'queued' end,
    payment_status = case o.status
      when 'paid' then 'paid'
      when 'cancelled' then 'waived'
      else 'unpaid'
    end,
    paid_at = case when o.status = 'paid' then o.updated_at end,
    cancelled_at = case when o.status = 'cancelled' then o.updated_at end,
    waived_at = case when o.status = 'cancelled' then o.updated_at end,
    estimated_minutes = coalesce(p.estimated_minutes, 0) * o.quantity
from public.products p
where p.id = o.product_id;

create unique index if not exists orders_user_idempotency_idx
  on public.orders (user_id, idempotency_key)
  where idempotency_key is not null;

create index if not exists orders_user_status_created_idx
  on public.orders (user_id, status, created_at desc);
create index if not exists orders_payment_fulfilment_created_idx
  on public.orders (payment_status, fulfilment_status, created_at asc);
create index if not exists orders_product_created_idx
  on public.orders (product_id, created_at desc);

-- ---------- normalised shop filaments + stock ledger ----------
create table if not exists public.shop_filaments (
  id uuid primary key default gen_random_uuid(),
  line_id text not null,
  line_name text not null,
  color_name text not null,
  hex text not null check (hex ~ '^#[0-9A-Fa-f]{6}$'),
  finish jsonb not null default '{}'::jsonb,
  stock_grams int check (stock_grams is null or stock_grams >= 0),
  low_stock_grams int check (low_stock_grams is null or low_stock_grams >= 0),
  active boolean not null default true,
  sort_order int not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create unique index if not exists shop_filaments_line_color_idx
  on public.shop_filaments (line_id, lower(color_name));

drop trigger if exists shop_filaments_set_updated_at on public.shop_filaments;
create trigger shop_filaments_set_updated_at
  before update on public.shop_filaments
  for each row execute procedure public.touch_updated_at();

alter table public.shop_filaments enable row level security;

create table if not exists public.filament_stock_movements (
  id uuid primary key default gen_random_uuid(),
  filament_id uuid references public.shop_filaments(id) on delete set null,
  line_id text,
  color_name text,
  delta_grams int not null,
  balance_after_grams int,
  reason text not null,
  order_id uuid references public.orders(id) on delete set null,
  actor_type text not null default 'system',
  actor_id text,
  note text,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

create index if not exists filament_movements_filament_created_idx
  on public.filament_stock_movements (filament_id, created_at desc);
create index if not exists filament_movements_order_idx
  on public.filament_stock_movements (order_id);

alter table public.filament_stock_movements enable row level security;

-- Backfill from the legacy singleton JSON setting.
insert into public.shop_filaments (
  line_id, line_name, color_name, hex, finish, stock_grams, low_stock_grams, sort_order
)
select
  entry ->> 'line_id',
  coalesce(entry ->> 'line_name', entry ->> 'line_id'),
  entry ->> 'name',
  coalesce(entry ->> 'hex', '#888888'),
  coalesce(entry -> 'finish', '{}'::jsonb),
  case when entry ->> 'stock_kg' is not null and entry ->> 'stock_kg' <> ''
       then round((entry ->> 'stock_kg')::numeric * 1000)::int end,
  case when entry ->> 'stock_kg' is not null and entry ->> 'stock_kg' <> '' then 100 end,
  (ord - 1)::int
from public.shop_settings s,
     lateral jsonb_array_elements(coalesce(s.filaments, '[]'::jsonb)) with ordinality as t(entry, ord)
where s.id = 1
on conflict (line_id, lower(color_name)) do nothing;

insert into public.filament_stock_movements (
  filament_id, line_id, color_name, delta_grams, balance_after_grams,
  reason, actor_type, actor_id, note
)
select id, line_id, color_name, coalesce(stock_grams, 0), stock_grams,
       'migration_backfill', 'system', null, 'Backfilled from shop_settings JSON'
from public.shop_filaments
where not exists (
  select 1 from public.filament_stock_movements m where m.filament_id = shop_filaments.id
);

-- ---------- audit log ----------
create table if not exists public.audit_logs (
  id uuid primary key default gen_random_uuid(),
  actor_type text not null default 'system',
  actor_id text,
  action text not null,
  entity_type text not null,
  entity_id text,
  before_data jsonb,
  after_data jsonb,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

create index if not exists audit_logs_entity_created_idx
  on public.audit_logs (entity_type, entity_id, created_at desc);
create index if not exists audit_logs_created_idx
  on public.audit_logs (created_at desc);

alter table public.audit_logs enable row level security;

-- ---------- DB-backed fixed-window rate limits ----------
create table if not exists public.rate_limits (
  key_hash text primary key,
  window_start timestamptz not null,
  expires_at timestamptz not null,
  hits int not null default 0
);

create index if not exists rate_limits_expires_idx
  on public.rate_limits (expires_at);

alter table public.rate_limits enable row level security;

-- ---------- housekeeping indexes ----------
create index if not exists sessions_expires_idx
  on public.sessions (expires_at);
create index if not exists auth_tokens_expires_idx
  on public.auth_tokens (expires_at, used_at);
create index if not exists users_role_idx
  on public.users (role);
