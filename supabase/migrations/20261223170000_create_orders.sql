-- Orders: a logged-in user orders a product variant; the order snapshots
-- name/colour/price so history survives catalogue changes. Status
-- 'pending' means the amount is still owed (the user's "debt");
-- 'paid' settles it, 'cancelled' forgives it (and restocks, handled
-- by the backend — cancelled is terminal).

create table public.orders (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.users(id) on delete cascade,
  product_id uuid references public.products(id) on delete set null,
  variant_id uuid references public.product_variants(id) on delete set null,
  product_name text not null,
  color_name text not null,
  color_hex text not null default '#888888',
  unit_price_cents int not null check (unit_price_cents >= 0),
  quantity int not null check (quantity > 0),
  total_cents int not null check (total_cents >= 0),
  status text not null default 'pending'
    check (status in ('pending', 'paid', 'cancelled')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table public.orders enable row level security;

drop trigger if exists orders_set_updated_at on public.orders;
create trigger orders_set_updated_at
  before update on public.orders
  for each row execute procedure public.touch_updated_at();
