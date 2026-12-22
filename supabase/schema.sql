-- SwiftSlip NG production schema (Supabase / Postgres 15+).
-- Run once in the Supabase SQL editor.
-- Auth: traders sign in with Supabase ANONYMOUS auth (Authentication > Providers > Anonymous sign-ins: ON), so they type nothing.
-- Rule: the browser can never change credits. Only the functions below and the service role (edge functions) can.

create extension if not exists pgcrypto;

-- ---------- agents ----------
create table agents (
  code        text primary key check (code ~ '^[A-Z0-9]{4,12}$'),
  user_id     uuid unique references auth.users(id) on delete set null,
  name        text not null,
  phone       text,
  payout_bank text,
  pin_hash    text,                      -- set with set_agent_pin(), never by the browser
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
  ref_code      text references agents(code),
  free_left     int  not null default 3 check (free_left >= 0),
  pro_left      int  not null default 0 check (pro_left  >= 0),
  tickets       int  not null default 0 check (tickets   >= 0),
  spins_used    int  not null default 0,
  is_paid       boolean not null default false,
  created_at    timestamptz not null default now()
);
create index on traders (ref_code);
create index on traders (market);

create or replace function lock_ref_code() returns trigger language plpgsql set search_path = public, pg_catalog as $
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
  doc_no      text not null,
  kind        text not null check (kind in ('receipt','waybill')),
  customer    text,
  items       jsonb not null,
  total       numeric(14,2) not null check (total >= 0),
  pay_method  text,
  used_pro    boolean not null default false,
  flagged     boolean not null default false,      -- phone claimed a credit the server did not have
  verify_code text not null,
  issued_on   date not null,
  issued_at   timestamptz not null,
  synced_at   timestamptz not null default now(),
  unique (trader_id, doc_no)
);
create index on receipts (trader_id, issued_on);

-- Server-side credit spending. Runs once per new receipt (re-uploads hit the unique key and never reach here).
create or replace function apply_receipt_credit() returns trigger language plpgsql security definer set search_path = public as $$
declare t traders%rowtype;
begin
  select * into t from traders where id = new.trader_id for update;
  if new.used_pro and t.pro_left > 0 then
    update traders set pro_left = pro_left - 1, tickets = tickets + 1 where id = t.id;
  elsif not new.used_pro and t.free_left > 0 then
    update traders set free_left = free_left - 1, tickets = tickets + 1 where id = t.id;
  elsif not new.used_pro and t.pro_left > 0 then       -- free ran out on the server but Pro is available: spend Pro
    update traders set pro_left = pro_left - 1, tickets = tickets + 1 where id = t.id;
    update receipts set used_pro = true where id = new.id;
  else
    update receipts set flagged = true where id = new.id;   -- no credit left: keep the record, give no rewards
  end if;
  return null;
end $$;
create trigger receipts_spend after insert on receipts for each row execute function apply_receipt_credit();

-- ---------- payments and vouchers ----------
create table payments (
  id          uuid primary key default gen_random_uuid(),
  provider    text not null check (provider in ('paystack','selar','cash_agent','voucher')),
  reference   text not null,
  trader_id   uuid references traders(id),
  agent_code  text references agents(code),
  amount      numeric(14,2) not null,
  status      text not null default 'pending' check (status in ('pending','success','failed')),
  credited_at timestamptz,
  raw         jsonb,
  created_at  timestamptz not null default now(),
  unique (provider, reference)
);
create index on payments (trader_id);
create index on payments (agent_code);

create table vouchers (
  code        text primary key,
  credits     int not null default 50,
  tickets     int not null default 10,
  payment_id  uuid references payments(id),
  redeemed_by uuid references traders(id),
  redeemed_at timestamptz,
  created_at  timestamptz not null default now()
);
create index on vouchers (redeemed_by);
-- One voucher per unmatched payment; prevents duplicate codes on webhook retries.
create unique index if not exists vouchers_payment_id_unique on vouchers(payment_id) where payment_id is not null;

create table commissions (
  id          uuid primary key default gen_random_uuid(),
  agent_code  text not null references agents(code),
  payment_id  uuid not null unique references payments(id),
  trader_id   uuid not null references traders(id),
  amount      numeric(14,2) not null,
  status      text not null default 'owed' check (status in ('owed','paid')),
  paid_ref    text,
  created_at  timestamptz not null default now()
);
create index on commissions (agent_code);
create index on commissions (trader_id);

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
  tickets_in int,
  drawn_at  timestamptz not null default now()
);
create index on raffle_draws (winner_id);

create table pin_attempts (id bigint generated always as identity primary key, agent_code text, trader_id uuid, ok boolean, at timestamptz not null default now());
create index on pin_attempts (agent_code, at);

-- ---------- admin-only views (nobody but the service role can read them) ----------
create view active_days with (security_invoker = true) as
  select trader_id, count(distinct issued_on) as days from receipts where not flagged group by trader_id;

create view monthly_leaderboard with (security_invoker = true) as
  select t.id as trader_id, t.shop_name, t.market, date_trunc('month', r.issued_on)::date as month,
         count(*) as receipts, count(distinct r.issued_on) as active_days,
         count(*) * 10 + count(distinct r.issued_on) * 50 as score
  from receipts r join traders t on t.id = r.trader_id
  where not r.flagged
  group by t.id, t.shop_name, t.market, date_trunc('month', r.issued_on);

-- ---------- credit a successful payment (service role / other functions only) ----------
create or replace function credit_payment(p_payment uuid) returns void
language plpgsql security definer set search_path = public as $$
declare pay payments%rowtype; tr traders%rowtype; a_code text;
begin
  select * into pay from payments where id = p_payment for update;
  if pay.status <> 'success' then raise exception 'payment not successful'; end if;
  if pay.credited_at is not null then return; end if;                -- already credited, do nothing
  if pay.trader_id is null then raise exception 'payment has no trader'; end if;
  select * into tr from traders where id = pay.trader_id for update;
  update traders set pro_left = pro_left + 50, tickets = tickets + 10, is_paid = true where id = tr.id;
  update payments set credited_at = now() where id = pay.id;
  a_code := coalesce(pay.agent_code, tr.ref_code);
  if a_code is not null then
    insert into commissions (agent_code, payment_id, trader_id, amount) values (a_code, pay.id, tr.id, round(pay.amount * 0.5, 2));
  end if;
end $$;
revoke all on function credit_payment(uuid) from public, anon, authenticated;

-- ---------- vouchers ----------
create or replace function make_vouchers(n int) returns setof text
language plpgsql security definer set search_path = public as $$
declare c text;
begin
  for i in 1..n loop
    c := 'SS-' || upper(substr(encode(gen_random_bytes(5), 'hex'), 1, 8));
    insert into vouchers (code) values (c);
    return next c;
  end loop;
end $$;
revoke all on function make_vouchers(int) from public, anon, authenticated;

create or replace function redeem_voucher(p_code text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v vouchers%rowtype; me uuid := auth.uid();
begin
  if me is null or not exists (select 1 from traders where id = me) then return jsonb_build_object('ok', false, 'error', 'no_shop'); end if;
  select * into v from vouchers where code = upper(trim(p_code)) for update;
  if not found then return jsonb_build_object('ok', false, 'error', 'bad_code'); end if;
  if v.redeemed_by is not null then return jsonb_build_object('ok', false, 'error', 'used'); end if;
  update vouchers set redeemed_by = me, redeemed_at = now() where code = v.code;
  if v.payment_id is not null then
    update payments set trader_id = me where id = v.payment_id and trader_id is null;
    perform credit_payment(v.payment_id);
  else
    update traders set pro_left = pro_left + v.credits, tickets = tickets + v.tickets, is_paid = true where id = me;
  end if;
  return jsonb_build_object('ok', true);
end $$;
grant execute on function redeem_voucher(text) to authenticated;

-- ---------- agents ----------
create or replace function become_agent(p_name text, p_phone text default null) returns jsonb
language plpgsql security definer set search_path = public as $$
declare me uuid := auth.uid(); base text; c text; a agents%rowtype;
begin
  if me is null then return jsonb_build_object('ok', false); end if;
  select * into a from agents where user_id = me;
  if found then return jsonb_build_object('ok', true, 'code', a.code, 'name', a.name); end if;
  base := coalesce(nullif(left(regexp_replace(upper(p_name), '[^A-Z]', '', 'g'), 4), ''), 'AGNT');
  loop
    c := base || (100 + floor(random() * 900))::int;
    exit when not exists (select 1 from agents where code = c);
  end loop;
  insert into agents (code, user_id, name, phone) values (c, me, left(trim(p_name), 60), p_phone);
  return jsonb_build_object('ok', true, 'code', c, 'name', trim(p_name));
end $$;
grant execute on function become_agent(text, text) to authenticated;

create or replace function set_agent_pin(p_code text, p_pin text) returns void
language sql security definer set search_path = public as $$
  update agents set pin_hash = extensions.crypt(p_pin, extensions.gen_salt('bf')) where code = upper(p_code);
$$;
revoke all on function set_agent_pin(text, text) from public, anon, authenticated;

create or replace function agent_load_credits(p_agent text, p_pin text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare a agents%rowtype; me uuid := auth.uid(); pid uuid; v_code text := upper(trim(p_agent));
begin
  if me is null or not exists (select 1 from traders where id = me) then return jsonb_build_object('ok', false, 'error', 'no_shop'); end if;
  -- 5 wrong tries per phone and 20 per agent code in 15 minutes, so a 4-digit PIN cannot be guessed.
  if (select count(*) from pin_attempts where trader_id = me and not ok and at > now() - interval '15 minutes') >= 5
     or (select count(*) from pin_attempts where agent_code = v_code and not ok and at > now() - interval '15 minutes') >= 20 then
    return jsonb_build_object('ok', false, 'error', 'locked');
  end if;
  select * into a from agents where agents.code = v_code;
  if not found or a.pin_hash is null or a.pin_hash <> extensions.crypt(p_pin, a.pin_hash) then
    insert into pin_attempts values (v_code, me, false);
    return jsonb_build_object('ok', false, 'error', 'bad_pin');
  end if;
  insert into pin_attempts values (v_code, me, true);
  update traders set ref_code = a.code where id = me and ref_code is null;
  insert into payments (provider, reference, trader_id, agent_code, amount, status)
  values ('cash_agent', gen_random_uuid()::text, me, a.code, 1000, 'success') returning id into pid;
  perform credit_payment(pid);
  return jsonb_build_object('ok', true);
end $$;
grant execute on function agent_load_credits(text, text) to authenticated;

create or replace function my_agent_stats() returns jsonb
language sql security definer stable set search_path = public as $$
  select jsonb_build_object(
    'code', a.code,
    'traders', (select count(*) from traders t where t.ref_code = a.code),
    'paid_traders', (select count(distinct trader_id) from commissions c where c.agent_code = a.code),
    'packs', (select count(*) from commissions c where c.agent_code = a.code),
    'earned', coalesce((select sum(amount) from commissions c where c.agent_code = a.code), 0),
    'owed', coalesce((select sum(amount) from commissions c where c.agent_code = a.code and c.status = 'owed'), 0))
  from agents a where a.user_id = auth.uid();
$$;
grant execute on function my_agent_stats() to authenticated;

create or replace function my_agent_book() returns table (shop_name text, phone text, market text, packs bigint, joined date)
language sql security definer stable set search_path = public as $$
  select t.shop_name, t.phone, t.market,
         (select count(*) from commissions c where c.trader_id = t.id and c.agent_code = a.code), t.created_at::date
  from agents a join traders t on t.ref_code = a.code
  where a.user_id = auth.uid() order by t.created_at desc limit 200;
$$;
grant execute on function my_agent_book() to authenticated;

-- ---------- rewards ----------
create or replace function spin_wheel() returns jsonb
language plpgsql security definer set search_path = public as $$
declare me uuid := auth.uid(); earned int; used int; prize text; r float := random(); claim text;
begin
  select floor(count(*) / 5.0)::int into earned from receipts where trader_id = me and not flagged;
  select spins_used into used from traders where id = me for update;
  if used is null or earned <= used then return jsonb_build_object('ok', false, 'error', 'no_spin'); end if;
  update traders set spins_used = spins_used + 1 where id = me;
  if    r < .18 then prize := '+2 Pro receipts';     update traders set pro_left = pro_left + 2 where id = me;
  elsif r < .43 then prize := '+1 raffle ticket';    update traders set tickets = tickets + 1 where id = me;
  elsif r < .53 then prize := 'N100 airtime';
  elsif r < .65 then prize := '+3 raffle tickets';   update traders set tickets = tickets + 3 where id = me;
  elsif r < .85 then prize := '+1 Pro receipt';      update traders set pro_left = pro_left + 1 where id = me;
  elsif r < .90 then prize := 'Try again';
  elsif r < .95 then prize := '+5 raffle tickets';   update traders set tickets = tickets + 5 where id = me;
  else               prize := 'N200 airtime'; end if;
  if prize like '%airtime' then claim := 'AIR-' || upper(substr(md5(random()::text), 1, 6)); end if;
  if prize <> 'Try again' then insert into spins (trader_id, prize, claim_code) values (me, prize, claim); end if;
  return jsonb_build_object('ok', true, 'prize', prize, 'claim', claim);
end $$;
grant execute on function spin_wheel() to authenticated;

-- Top 5 in the caller's market this month, plus the caller's own score and rank.
create or replace function market_leaders() returns jsonb
language plpgsql security definer stable set search_path = public as $$
declare me uuid := auth.uid(); mk text; res jsonb;
begin
  select market into mk from traders where id = me;
  with s as (
    select trader_id, shop_name, score, rank() over (order by score desc) as rnk
    from monthly_leaderboard where market = mk and month = date_trunc('month', now())::date
  )
  select jsonb_build_object(
    'market', mk,
    'top', coalesce((select jsonb_agg(jsonb_build_object('shop', shop_name, 'score', score, 'rank', rnk) order by rnk) from (select * from s order by rnk limit 5) x), '[]'::jsonb),
    'me', (select jsonb_build_object('score', score, 'rank', rnk) from s where trader_id = me))
  into res;
  return res;
end $$;
grant execute on function market_leaders() to authenticated;

create or replace function latest_raffle() returns jsonb
language sql security definer stable set search_path = public as $$
  select coalesce((select jsonb_build_object('week_of', d.week_of, 'shop', t.shop_name, 'market', t.market, 'prize', d.prize, 'you', d.winner_id = auth.uid())
                   from raffle_draws d join traders t on t.id = d.winner_id order by d.week_of desc limit 1), 'null'::jsonb);
$$;
grant execute on function latest_raffle() to authenticated;

-- Weekly draw. Each ticket is one entry. Tickets reset to 0 after the draw. Schedule with pg_cron:
--   select cron.schedule('swiftslip-raffle', '0 17 * * 0', $$ select run_weekly_raffle('N10,000 cash') $$);   -- Sundays 18:00 WAT
create or replace function run_weekly_raffle(p_prize text) returns uuid
language plpgsql security definer set search_path = public as $$
declare wk date := date_trunc('week', now())::date; total int; pick int; win uuid; acc int := 0; r record;
begin
  if exists (select 1 from raffle_draws where week_of = wk) then return null; end if;
  select coalesce(sum(tickets), 0) into total from traders;
  if total = 0 then return null; end if;
  pick := 1 + floor(random() * total)::int;
  for r in select id, tickets from traders where tickets > 0 order by id loop
    acc := acc + r.tickets;
    if acc >= pick then win := r.id; exit; end if;
  end loop;
  insert into raffle_draws (week_of, winner_id, prize, tickets_in) values (wk, win, p_prize, total);
  update traders set tickets = 0;
  return win;
end $$;
revoke all on function run_weekly_raffle(text) from public, anon, authenticated;

-- ---------- row level security ----------
alter table traders       enable row level security;
alter table receipts      enable row level security;
alter table spins         enable row level security;
alter table agents        enable row level security;
alter table commissions   enable row level security;
alter table payments      enable row level security;
alter table vouchers      enable row level security;
alter table raffle_draws  enable row level security;
alter table pin_attempts  enable row level security;

create policy traders_self_read   on traders  for select using (id = (select auth.uid()));
create policy traders_self_update on traders  for update using (id = (select auth.uid())) with check (id = (select auth.uid()));
revoke insert, delete on traders from anon, authenticated;
revoke update on traders from anon, authenticated;
grant  update (shop_name, phone, market, bank_info, birthday) on traders to authenticated;   -- never credits or ref_code

create policy receipts_self_read on receipts for select using (trader_id = (select auth.uid()));
revoke insert, update, delete on receipts from anon, authenticated;     -- only the sync-receipts edge function writes

create policy spins_self_read    on spins    for select using (trader_id = (select auth.uid()));
create policy agents_self_read   on agents   for select using (user_id = (select auth.uid()));
revoke insert, update, delete on agents, spins, commissions from anon, authenticated;
create policy commissions_agent_read on commissions for select using (agent_code in (select code from agents where user_id = (select auth.uid())));
-- payments, vouchers, raffle_draws, pin_attempts: RLS on, no policies, so only the service role and the functions above can use them.
revoke all on payments, vouchers, raffle_draws, pin_attempts, active_days, monthly_leaderboard from anon, authenticated;

-- Security hardening: SECURITY DEFINER RPCs are never callable by anon.
revoke all on function public.agent_load_credits(text, text) from public, anon;
revoke all on function public.apply_receipt_credit() from public, anon, authenticated;
revoke all on function public.become_agent(text, text) from public, anon;
revoke all on function public.latest_raffle() from public, anon;
revoke all on function public.market_leaders() from public, anon;
revoke all on function public.my_agent_book() from public, anon;
revoke all on function public.my_agent_stats() from public, anon;
revoke all on function public.redeem_voucher(text) from public, anon;
revoke all on function public.spin_wheel() from public, anon;
