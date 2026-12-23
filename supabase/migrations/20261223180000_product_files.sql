-- Model files: owners upload an .stl/.3mf per item; members preview it
-- in 3D (see preview.html). Bytes live in Postgres for now (toy-shop
-- scale, no extra storage service/secrets); the list endpoint never
-- returns file_data, only the dedicated file endpoint streams it.

create table public.product_files (
  product_id uuid primary key references public.products(id) on delete cascade,
  file_name text not null,
  file_format text not null check (file_format in ('stl', '3mf')),
  file_data bytea not null,
  created_at timestamptz not null default now()
);

alter table public.product_files enable row level security;
