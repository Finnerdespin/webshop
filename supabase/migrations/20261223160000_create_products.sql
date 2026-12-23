-- Shop catalogue: products (name, price, thumbnail) with colour
-- variants, each variant carrying its own stock count. Only the
-- Render backend writes (as Postgres owner); RLS stays enabled with
-- no policies, same as the account tables.

create table public.products (
  id uuid primary key default gen_random_uuid(),
  name text not null check (char_length(btrim(name)) > 0),
  price_cents int not null check (price_cents >= 0),
  thumbnail_url text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table public.product_variants (
  id uuid primary key default gen_random_uuid(),
  product_id uuid not null references public.products(id) on delete cascade,
  color_name text not null check (char_length(btrim(color_name)) > 0),
  color_hex text not null default '#888888'
    check (color_hex ~ '^#[0-9A-Fa-f]{6}$'),
  stock int not null default 0 check (stock >= 0),
  sort_order int not null default 0,
  created_at timestamptz not null default now()
);

create unique index product_variants_product_color_idx
  on public.product_variants (product_id, lower(color_name));

alter table public.products enable row level security;
alter table public.product_variants enable row level security;

drop trigger if exists products_set_updated_at on public.products;
create trigger products_set_updated_at
  before update on public.products
  for each row execute procedure public.touch_updated_at();
