-- Filament open state: each shop filament is either already opened,
-- closed but can be opened, or closed and won't be opened (not orderable).

alter table public.shop_filaments
  add column if not exists state text not null default 'closed_can_open';

alter table public.shop_filaments
  drop constraint if exists shop_filaments_state_check,
  add constraint shop_filaments_state_check
    check (state in ('opened', 'closed_can_open', 'closed_wont_open'));
