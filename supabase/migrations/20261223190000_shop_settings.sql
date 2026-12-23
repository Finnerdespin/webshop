-- Shop-wide settings (singleton row id = 1). `filaments` is the
-- owner-configured list of Bambu Lab filaments (line + colour, with
-- hex/finish snapshotted by the backend from filaments.js) that the
-- 3D preview offers for ALL products. Empty list = full catalogue.

create table public.shop_settings (
  id int primary key check (id = 1),
  filaments jsonb not null default '[]'::jsonb,
  updated_at timestamptz not null default now()
);

insert into public.shop_settings (id) values (1)
on conflict (id) do nothing;

alter table public.shop_settings enable row level security;

drop trigger if exists shop_settings_set_updated_at on public.shop_settings;
create trigger shop_settings_set_updated_at
  before update on public.shop_settings
  for each row execute procedure public.touch_updated_at();
