-- SwiftSlip NG production schema (Supabase / Postgres).
-- Run in the Supabase SQL editor. Every trader signs in with phone OTP (Supabase Auth, phone provider).
-- Credits are only ever changed by SECURITY DEFINER functions or the service role, never by the browser directly.

create extension if not exists pgcrypto;

-- ---------- agents ----------
create table agents (
  code        text primary key check (code ~ '^[A-Z0-9]{4,12}$'),
  user_id     uuid unique references auth.users(id) on delete set null,
  name        text not null,
  phone       text,
  payout_bank text,                      -- account name + number for payouts
  pin_hash    text,                      -- crypt('1234', gen_salt('bf')), set by admin only
  created_at  timestamptz not null default now()
);

-- ---------- traders (one row per shop, id = auth user id) ----------
create table traders (
  id            uuid primary key references auth.users(id) on delete cascade,
  shop_name     text not null,
  phone         text not null,
  market        text not null,
  bank_info     text,
  birthday      date,
  logo_url      text,
  ref_code      text references agents(code),     -- set once, never updated (see trigger below)
  free_left     int  not null default 3 check (free_left >= 0),
  pro_left      int  not null default 0 check (pro_left  >= 0),
  tickets       int  not null default 0 check (tickets   >= 0),
  spins_used    int  not null default 0,
  is_paid       boolean not null default false,
  created_at    timestamptz not null default now()
);
create index on traders (ref_code);
create index on traders (market);

create or replace function lock_ref_code() returns trigger language plpgsql as $$
begin
  if old.ref_code is not null and new.ref_code is distinct from old.ref_code then
    raise exception 'ref_code is permanent';
  end if;
  return new;
end $$;
create trigger traders_lock_ref before update on traders for each row execute function lock_ref_code();

-- ---------- receipts and waybills ----------
create table receipts (
  id          uuid primary key default gen_random_uuid(),
  trader_id   uuid not null references traders(id) on delete cascade,
  doc_no      text not null,                      -- e.g. SS-261218-01, made on the phone
  kind        text not null check (kind in ('receipt','waybill')),
  customer    text,
  items       jsonb not null,
  total       numeric(14,2) not null check (total >= 0),
  pay_method  text,
  used_pro    boolean not null default false,
  verify_code text not null,                      -- the 5-digit check printed on the picture
  issued_on   date not null,                      -- the trader's local date, used for streaks
  issued_at   timestamptz not null,
  synced_at   timestamptz not null default now(),
  unique (trader_id, doc_no)                      -- replaying the same offline upload does nothing
);
create index on receipts (trader_id, issued_on);

-- ---------- payments and vouchers ----------
create table payments (
  id          uuid primary key default gen_random_uuid(),
  provider    text not null check (provider in ('paystack','selar','cash_agent','voucher')),
  reference   text not null,
  trader_id   uuid references traders(id),
  agent_code  text references agents(code),
  amount      numeric(14,2) not null,
  status      text not null default 'pending' check (status in ('pending','success','failed')),
  raw         jsonb,
  created_at  timestamptz not null default now(),
  unique (provider, reference)                    -- a webhook can arrive twice; it is only counted once
);

create table vouchers (
  code        text primary key,
  credits     int not null default 50,
  tickets     int not null default 10,
  payment_id  uuid references payments(id),
  redeemed_by uuid references traders(id),
  redeemed_at timestamptz,
  created_at  timestamptz not null default now()
);

-- ---------- commissions (50% of every N1,000 pack) ----------
create table commissions (
  id          uuid primary key default gen_random_uuid(),
  agent_code  text not null references agents(code),
  payment_id  uuid not null unique references payments(id),   -- one commission per payment
  trader_id   uuid not null references traders(id),
  amount      numeric(14,2) not null,
  status      text not null default 'owed' check (status in ('owed','paid')),
  paid_ref    text,
  created_at  timestamptz not null default now()
);

-- ---------- rewards ----------
create table spins (
  id         uuid primary key default gen_random_uuid(),
  trader_id  uuid not null references traders(id) on delete cascade,
  prize      text not null,
  claim_code text,
  created_at timestamptz not null default now()
);

create table raffle_draws (
  id        uuid primary key default gen_random_uuid(),
  week_of   date not null unique,
  winner_id uuid references traders(id),
  prize     text,
  drawn_at  timestamptz
);

-- ---------- views ----------
create view active_days as
  select trader_id, count(distinct issued_on) as days from receipts group by trader_id;

create view monthly_leaderboard as
  select t.id as trader_id, t.shop_name, t.market,
         date_trunc('month', r.issued_on)::date as month,
         count(*) as receipts,
         count(distinct r.issued_on) as active_days,
         count(*) * 10 + count(distinct r.issued_on) * 50 as score,
         rank() over (partition by t.market, date_trunc('month', r.issued_on) order by count(*) * 10 + count(distinct r.issued_on) * 50 desc) as market_rank
  from receipts r join traders t on t.id = r.trader_id
  group by t.id, t.shop_name, t.market, date_trunc('month', r.issued_on);

create view agent_dashboard as
  select a.code,
         count(distinct t.id) as traders,
         count(distinct c.trader_id) as paid_traders,
         coalesce(sum(c.amount), 0) as earned,
         coalesce(sum(c.amount) filter (where c.status = 'owed'), 0) as owed
  from agents a
  left join traders t on t.ref_code = a.code
  left join commissions c on c.agent_code = a.code
  group by a.code;

-- ---------- credit a successful payment (called by the webhook, service role only) ----------
create or replace function credit_payment(p_payment uuid) returns void
language plpgsql security definer set search_path = public as $$
declare pay payments%rowtype; tr traders%rowtype;
begin
  select * into pay from payments where id = p_payment for update;
  if pay.status <> 'success' then raise exception 'payment not successful'; end if;
  select * into tr from traders where id = pay.trader_id for update;
  if exists (select 1 from commissions where payment_id = p_payment) then return; end if;  -- already credited
  update traders set pro_left = pro_left + 50, tickets = tickets + 10, is_paid = true where id = tr.id;
  if coalesce(pay.agent_code, tr.ref_code) is not null then
    insert into commissions (agent_code, payment_id, trader_id, amount)
    values (coalesce(pay.agent_code, tr.ref_code), p_payment, tr.id, pay.amount * 0.5);
  end if;
end $$;
revoke all on function credit_payment(uuid) from public, anon, authenticated;

-- ---------- trader redeems a voucher code or a ?unlock=TOKEN link ----------
create or replace function redeem_voucher(p_code text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v vouchers%rowtype; me uuid := auth.uid();
begin
  select * into v from vouchers where code = upper(trim(p_code)) for update;
  if not found then return jsonb_build_object('ok', false, 'error', 'bad_code'); end if;
  if v.redeemed_by is not null then return jsonb_build_object('ok', false, 'error', 'used'); end if;
  update vouchers set redeemed_by = me, redeemed_at = now() where code = v.code;
  update traders set pro_left = pro_left + v.credits, tickets = tickets + v.tickets, is_paid = true where id = me;
  if v.payment_id is not null then perform credit_payment(v.payment_id); end if;
  return jsonb_build_object('ok', true, 'credits', v.credits);
end $$;
grant execute on function redeem_voucher(text) to authenticated;

-- ---------- agent loads credits for a trader with a 4-digit PIN ----------
create table pin_attempts (agent_code text, trader_id uuid, ok boolean, at timestamptz default now());
create or replace function agent_load_credits(p_agent text, p_pin text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare a agents%rowtype; me uuid := auth.uid(); pid uuid;
begin
  if (select count(*) from pin_attempts where trader_id = me and not ok and at > now() - interval '15 minutes') >= 5 then
    return jsonb_build_object('ok', false, 'error', 'locked');
  end if;
  select * into a from agents where code = upper(trim(p_agent));
  if not found or a.pin_hash is null or a.pin_hash <> crypt(p_pin, a.pin_hash) then
    insert into pin_attempts values (upper(trim(p_agent)), me, false);
    return jsonb_build_object('ok', false, 'error', 'bad_pin');
  end if;
  insert into pin_attempts values (a.code, me, true);
  insert into payments (provider, reference, trader_id, agent_code, amount, status)
  values ('cash_agent', gen_random_uuid()::text, me, a.code, 1000, 'success') returning id into pid;
  perform credit_payment(pid);
  return jsonb_build_object('ok', true);
end $$;
grant execute on function agent_load_credits(text, text) to authenticated;

-- ---------- spend a credit when a receipt syncs (anti-fraud: server decides what is Pro) ----------
create or replace function spin_wheel() returns jsonb
language plpgsql security definer set search_path = public as $$
declare me uuid := auth.uid(); earned int; used int; prize text; r float := random();
begin
  select floor(count(*) / 5.0)::int into earned from receipts where trader_id = me;
  select spins_used into used from traders where id = me for update;
  if earned <= used then return jsonb_build_object('ok', false, 'error', 'no_spin'); end if;
  update traders set spins_used = spins_used + 1 where id = me;
  if r < .18 then prize := '+2 Pro receipts'; update traders set pro_left = pro_left + 2 where id = me;
  elsif r < .43 then prize := '+1 raffle ticket'; update traders set tickets = tickets + 1 where id = me;
  elsif r < .53 then prize := 'N100 airtime';
  elsif r < .65 then prize := '+3 raffle tickets'; update traders set tickets = tickets + 3 where id = me;
  elsif r < .85 then prize := '+1 Pro receipt'; update traders set pro_left = pro_left + 1 where id = me;
  elsif r < .90 then prize := 'Try again';
  elsif r < .95 then prize := '+5 raffle tickets'; update traders set tickets = tickets + 5 where id = me;
  else prize := 'N200 airtime'; end if;
  insert into spins (trader_id, prize, claim_code) values (me, prize, case when prize like '%airtime' then 'AIR-' || upper(substr(md5(random()::text), 1, 6)) end);
  return jsonb_build_object('ok', true, 'prize', prize);
end $$;
grant execute on function spin_wheel() to authenticated;

-- ---------- row level security ----------
alter table traders enable row level security;
alter table receipts enable row level security;
alter table spins enable row level security;
alter table agents enable row level security;
alter table commissions enable row level security;
alter table payments enable row level security;
alter table vouchers enable row level security;

create policy traders_self_read  on traders for select using (id = auth.uid());
create policy traders_self_insert on traders for insert with check (id = auth.uid() and free_left <= 3 and pro_left = 0 and tickets = 0 and is_paid = false);
-- Browser may edit shop details only. Credits columns are revoked below.
create policy traders_self_update on traders for update using (id = auth.uid()) with check (id = auth.uid());
revoke update on traders from authenticated;
grant  update (shop_name, phone, market, bank_info, birthday, logo_url, ref_code) on traders to authenticated;

create policy receipts_self_read on receipts for select using (trader_id = auth.uid());
-- Receipts are written only by the sync-receipts edge function (service role) so credits cannot be skipped.
create policy spins_self_read on spins for select using (trader_id = auth.uid());
create policy agents_self_read on agents for select using (user_id = auth.uid());
create policy commissions_agent_read on commissions for select using (agent_code in (select code from agents where user_id = auth.uid()));
-- payments and vouchers: no policies, so only the service role can touch them.
