-- SwiftSlip shared Core tables. Applied to project czcyhsczvccqhaibocix on 2026-12-22.
alter table public.receipts add column if not exists details jsonb not null default '{}'::jsonb;
create table if not exists public.products (
  id uuid primary key default gen_random_uuid(),
  trader_id uuid not null references public.traders(id) on delete cascade,
  name text not null check (length(trim(name)) between 1 and 100),
  sku text,
  unit text not null default 'piece' check (length(trim(unit)) between 1 and 24),
  unit_price numeric(14,2) not null default 0 check (unit_price >= 0),
  active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create unique index if not exists products_trader_sku_unique
  on public.products(trader_id, sku) where sku is not null and length(trim(sku)) > 0;
create index if not exists products_trader_active_idx on public.products(trader_id, active, name);
alter table public.products enable row level security;
revoke all on public.products from anon, authenticated;

create table if not exists public.channel_identities (
  id uuid primary key default gen_random_uuid(),
  trader_id uuid not null references public.traders(id) on delete cascade,
  channel text not null check (channel in ('sms','ussd')),
  phone_e164 text not null,
  provider text not null,
  verified_at timestamptz,
  created_at timestamptz not null default now(),
  unique(channel, phone_e164)
);
create index if not exists channel_identities_trader_idx on public.channel_identities(trader_id);
alter table public.channel_identities enable row level security;
revoke all on public.channel_identities from anon, authenticated;

create table if not exists public.channel_sessions (
  id uuid primary key default gen_random_uuid(),
  channel text not null check (channel in ('sms','ussd')),
  provider text not null,
  provider_session_id text,
  phone_e164 text not null,
  session_state jsonb not null default '{}'::jsonb,
  expires_at timestamptz not null,
  last_message_at timestamptz not null default now(),
  created_at timestamptz not null default now()
);
create unique index if not exists channel_sessions_provider_session_unique
  on public.channel_sessions(provider, provider_session_id) where provider_session_id is not null;
create index if not exists channel_sessions_expiry_idx on public.channel_sessions(expires_at);
alter table public.channel_sessions enable row level security;
revoke all on public.channel_sessions from anon, authenticated;

create table if not exists public.channel_messages (
  id uuid primary key default gen_random_uuid(),
  channel text not null check (channel in ('sms','ussd')),
  provider text not null,
  provider_message_id text not null,
  from_phone text not null,
  to_phone text,
  message_body text,
  processing_status text not null default 'received'
    check (processing_status in ('received','processed','rejected','failed')),
  response_body text,
  received_at timestamptz not null default now(),
  processed_at timestamptz,
  unique(provider, provider_message_id)
);
create index if not exists channel_messages_recent_idx on public.channel_messages(received_at desc);
alter table public.channel_messages enable row level security;
revoke all on public.channel_messages from anon, authenticated;
