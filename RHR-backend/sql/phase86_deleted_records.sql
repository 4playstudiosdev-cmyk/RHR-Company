-- phase86: archive of deleted expenses and deleted deposits (salesman cash closings).
-- Those rows are removed from their own tables, so a copy is kept here and shown in
-- Deleted Items with who deleted it, when and why. Nothing here is counted in any total.
create table if not exists public.deleted_records (
  id             uuid primary key default gen_random_uuid(),
  company_id     uuid,
  record_type    text not null,                 -- expense | cash_closing
  original_id    uuid,
  amount         numeric,
  record_date    date,                          -- the expense / deposit date
  description    text,                          -- category + description, or "Deposit to ..."
  original_data  jsonb,                         -- the full deleted row
  reason         text,
  deleted_by     uuid,
  deleted_at     timestamptz not null default now()
);

create index if not exists deleted_records_company_type_idx on public.deleted_records (company_id, record_type, deleted_at desc);

-- Only the backend (service role) reads/writes this table.
alter table public.deleted_records enable row level security;

-- Make PostgREST see the new table immediately.
notify pgrst, 'reload schema';
