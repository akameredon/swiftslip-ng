-- SwiftSlip printer network schema. Applied to project czcyhsczvccqhaibocix on 2026-12-22.
create table if not exists public.printer_devices (
  id uuid primary key default gen_random_uuid(),
  trader_id uuid not null references public.traders(id) on delete cascade,
  label text not null check (length(trim(label)) between 1 and 80),
  connection_type text not null default 'bridge'
    check (connection_type in ('bridge','wifi','ble','bluetooth_classic','usb','airprint','other')),
  capabilities jsonb not null default '{}'::jsonb,
  token_hash text not null unique,
  active boolean not null default true,
  created_at timestamptz not null default now(),
  last_seen_at timestamptz
);
create index if not exists printer_devices_trader_idx on public.printer_devices(trader_id, active);
create table if not exists public.print_jobs (
  id uuid primary key default gen_random_uuid(),
  trader_id uuid not null references public.traders(id) on delete cascade,
  receipt_id uuid not null references public.receipts(id) on delete cascade,
  device_id uuid references public.printer_devices(id) on delete set null,
  idempotency_key text not null check (length(idempotency_key) between 8 and 120),
  payload jsonb not null,
  status text not null default 'queued' check (status in ('queued','printing','printed','failed','cancelled')),
  attempts integer not null default 0 check (attempts >= 0),
  error_message text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  claimed_at timestamptz,
  completed_at timestamptz,
  unique (trader_id, idempotency_key)
);
create index if not exists print_jobs_queue_idx on public.print_jobs(trader_id, status, created_at);
create index if not exists print_jobs_device_idx on public.print_jobs(device_id, status, created_at);
create index if not exists print_jobs_receipt_idx on public.print_jobs(receipt_id);
alter table public.printer_devices enable row level security;
alter table public.print_jobs enable row level security;
revoke all on public.printer_devices, public.print_jobs from anon, authenticated;
create or replace function public.claim_swiftslip_print_jobs(p_device_id uuid, p_limit integer default 3)
returns setof public.print_jobs language plpgsql security definer set search_path = public, pg_catalog as $$
declare d public.printer_devices%rowtype;
begin
  select * into d from public.printer_devices where id = p_device_id and active = true for update;
  if not found then raise exception 'printer_not_authorized'; end if;
  update public.print_jobs
  set status = case when attempts >= 5 then 'failed' else 'queued' end,
      device_id = null, error_message = 'printer_bridge_timeout', updated_at = now()
  where trader_id = d.trader_id and status = 'printing'
    and claimed_at < now() - interval '90 seconds';
  return query
  with candidates as (
    select id from public.print_jobs where trader_id = d.trader_id and status = 'queued'
      and (device_id is null or device_id = p_device_id)
    order by created_at limit least(greatest(coalesce(p_limit, 3), 1), 10)
    for update skip locked
  )
  update public.print_jobs p set device_id = p_device_id, status = 'printing',
    attempts = p.attempts + 1, claimed_at = now(), updated_at = now()
  from candidates c where p.id = c.id returning p.*;
end;
$$;
revoke all on function public.claim_swiftslip_print_jobs(uuid, integer) from public, anon, authenticated;
grant execute on function public.claim_swiftslip_print_jobs(uuid, integer) to service_role;
