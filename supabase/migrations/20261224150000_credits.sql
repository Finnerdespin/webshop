-- Credits instead of debt: users hold a prepaid credits balance
-- (top-ups by an owner) and orders are paid from credits at checkout.
-- Legacy unpaid ('pending') orders keep working: they can still be
-- marked paid/waived by an owner, with credits_paid_cents = 0.

alter table public.users
  add column if not exists credits_cents int not null default 0 check (credits_cents >= 0);

alter table public.orders
  add column if not exists credits_paid_cents int not null default 0 check (credits_paid_cents >= 0);
