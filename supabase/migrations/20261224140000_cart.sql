-- Persistent shopping carts: one cart per user, items merge on re-add.
-- Pricing/stock are (re)computed server-side from products/variants/
-- shop filaments at read and checkout time; orders snapshot at checkout.

create table if not exists public.carts (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null unique references public.users(id) on delete cascade,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

drop trigger if exists carts_set_updated_at on public.carts;
create trigger carts_set_updated_at
  before update on public.carts
  for each row execute procedure public.touch_updated_at();

alter table public.carts enable row level security;

create table if not exists public.cart_items (
  id uuid primary key default gen_random_uuid(),
  cart_id uuid not null references public.carts(id) on delete cascade,
  product_id uuid not null references public.products(id) on delete cascade,
  variant_id uuid references public.product_variants(id) on delete cascade,
  kind text not null default 'single' check (kind in ('single', 'two_part')),
  quantity int not null check (quantity > 0 and quantity <= 99),
  part1_line_id text,
  part1_name text,
  part1_hex text,
  part2_line_id text,
  part2_name text,
  part2_hex text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

drop trigger if exists cart_items_set_updated_at on public.cart_items;
create trigger cart_items_set_updated_at
  before update on public.cart_items
  for each row execute procedure public.touch_updated_at();

alter table public.cart_items enable row level security;

create index if not exists cart_items_cart_created_idx
  on public.cart_items (cart_id, created_at asc);

-- Same single-part item merges instead of duplicating.
create unique index if not exists cart_items_single_unique_idx
  on public.cart_items (cart_id, product_id, variant_id)
  where kind = 'single' and variant_id is not null;

-- Same two-part configuration merges instead of duplicating.
create unique index if not exists cart_items_two_part_unique_idx
  on public.cart_items (cart_id, product_id, part1_line_id, lower(part1_name), part2_line_id, lower(part2_name))
  where kind = 'two_part';
