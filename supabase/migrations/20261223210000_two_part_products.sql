-- Two-part products (e.g. spiral fidget): made of two independently
-- coloured parts. Price depends on the chosen filaments: price_cents
-- when every part is PLA Basic, price_other_cents otherwise.
-- part1/2_grams split the product's total grams for stock deduction.

alter table public.products
  add column if not exists price_other_cents int check (price_other_cents >= 0),
  add column if not exists two_parts boolean not null default false,
  add column if not exists part1_grams int not null default 0 check (part1_grams >= 0),
  add column if not exists part2_grams int not null default 0 check (part2_grams >= 0);

alter table public.orders
  add column if not exists part1_line_id text,
  add column if not exists part1_name text,
  add column if not exists part1_hex text,
  add column if not exists part2_line_id text,
  add column if not exists part2_name text,
  add column if not exists part2_hex text,
  add column if not exists part1_grams int not null default 0 check (part1_grams >= 0),
  add column if not exists part2_grams int not null default 0 check (part2_grams >= 0);
