-- Material tracking:
-- * products.grams        — grams of filament one item takes (0 = unknown)
-- * orders.filament_*     — what an order consumed from a shop filament
--   (line/colour + grams), so cancelling can refund it. The matching
--   shop filament's stock_kg lives in shop_settings.filaments (jsonb);
--   missing/null stock_kg means "untracked" (no deduction).

alter table public.products
  add column if not exists grams int not null default 0 check (grams >= 0);

alter table public.orders
  add column if not exists filament_line_id text,
  add column if not exists filament_name text,
  add column if not exists filament_grams int not null default 0 check (filament_grams >= 0);
