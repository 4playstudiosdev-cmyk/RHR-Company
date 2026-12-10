-- phase85: history of every finished-product stock movement.
-- One row per change: + = stock in, - = stock out. The Stock Report is built from
-- these rows: Opening + In - Out = Closing.
create table if not exists public.product_stock_logs (
  id              uuid primary key default gen_random_uuid(),
  company_id      uuid,
  product_id      uuid not null references public.products(id) on delete cascade,
  quantity        numeric not null,              -- + in / - out
  balance_after   numeric,                       -- product stock right after this movement
  movement_type   text not null,                 -- opening | manual | adjustment | production | production_edit | production_revert
                                                 -- | sale | order_edit | invoice_deleted | transfer_out | transfer_in | earlier
  reference_type  text,                          -- order | production | transfer | ...
  reference_id    uuid,
  note            text,
  logged_date     date not null default ((now() at time zone 'Asia/Karachi')::date),
  created_by      uuid,
  created_at      timestamptz not null default now()
);

create index if not exists product_stock_logs_product_date_idx on public.product_stock_logs (product_id, logged_date);
create index if not exists product_stock_logs_company_date_idx on public.product_stock_logs (company_id, logged_date);
create index if not exists product_stock_logs_reference_idx on public.product_stock_logs (reference_type, reference_id);

-- Only the backend (service role) reads/writes this table.
alter table public.product_stock_logs enable row level security;

-- Make PostgREST see the new table immediately.
notify pgrst, 'reload schema';
