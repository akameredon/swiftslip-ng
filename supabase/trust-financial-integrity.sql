-- SwiftSlip Trust & Financial Integrity Engine
-- Run after supabase/schema.sql on a fresh project, or use the matching migrations
-- already applied to the live project on 2026-12-22.
create schema if not exists private;

create table if not exists public.business_memberships (
 id uuid primary key default gen_random_uuid(),
 business_id uuid not null references public.traders(id) on delete cascade,
 user_id uuid references auth.users(id) on delete set null,
 invited_email text not null,
 role text not null check (role in ('manager','cashier','auditor','lender')),
 status text not null default 'invited' check (status in ('invited','active','suspended','revoked')),
 invited_by uuid references auth.users(id) on delete set null,
 activated_at timestamptz,
 created_at timestamptz not null default now(),
 updated_at timestamptz not null default now(),
 constraint business_memberships_email_nonempty check (length(trim(invited_email)) between 3 and 254)
);
create unique index if not exists business_memberships_email_unique on public.business_memberships (business_id,lower(invited_email));
create unique index if not exists business_memberships_user_unique on public.business_memberships (business_id,user_id) where user_id is not null;
create index if not exists business_memberships_user_status_idx on public.business_memberships (user_id,status);

create table if not exists public.business_event_heads (
 business_id uuid primary key references public.traders(id) on delete cascade,
 last_sequence bigint not null default 0,
 last_hash text not null default repeat('0',64),
 updated_at timestamptz not null default now()
);
create table if not exists public.business_events (
 id uuid primary key default gen_random_uuid(),
 business_id uuid not null references public.traders(id) on delete cascade,
 sequence bigint not null,
 actor_user_id uuid references auth.users(id) on delete set null,
 family text not null check (family in ('financial','security','operational')),
 action text not null check (length(trim(action)) between 1 and 100),
 entity_type text not null check (length(trim(entity_type)) between 1 and 80),
 entity_id text,
 amount numeric(14,2),
 currency text not null default 'NGN' check (currency ~ '^[A-Z]{3}$'),
 source text not null default 'touch' check (source in ('touch','keypad','sms','ussd','printer','admin','system','import')),
 request_id text,
 details jsonb not null default '{}'::jsonb,
 occurred_at timestamptz not null default clock_timestamp(),
 previous_hash text not null,
 event_hash text not null,
 unique (business_id,sequence)
);
create unique index if not exists business_events_request_unique on public.business_events (business_id,request_id) where request_id is not null;
create index if not exists business_events_business_time_idx on public.business_events (business_id,occurred_at desc);
create index if not exists business_events_entity_idx on public.business_events (business_id,entity_type,entity_id);

create table if not exists public.approval_requests (
 id uuid primary key default gen_random_uuid(),
 business_id uuid not null references public.traders(id) on delete cascade,
 request_type text not null check (request_type in ('refund','void','price_override','receipt_correction','expense','inventory_adjustment')),
 requested_by uuid not null references auth.users(id),
 decided_by uuid references auth.users(id),
 status text not null default 'pending' check (status in ('pending','approved','rejected','cancelled')),
 receipt_id uuid references public.receipts(id) on delete restrict,
 amount numeric(14,2),
 reason text not null check (length(trim(reason)) between 3 and 1000),
 request_data jsonb not null default '{}'::jsonb,
 decision_note text,
 created_at timestamptz not null default now(),
 decided_at timestamptz,
 check (decided_by is null or decided_by <> requested_by),
 check ((status='pending' and decided_by is null and decided_at is null) or (status<>'pending' and decided_by is not null and decided_at is not null))
);
create index if not exists approval_requests_business_status_idx on public.approval_requests (business_id,status,created_at desc);

create table if not exists public.cash_reconciliations (
 id uuid primary key default gen_random_uuid(),
 business_id uuid not null references public.traders(id) on delete cascade,
 period_start date not null,
 period_end date not null,
 submitted_by uuid not null references auth.users(id),
 reviewed_by uuid references auth.users(id),
 status text not null default 'submitted' check (status in ('submitted','reviewed','disputed')),
 expected_cash numeric(14,2) not null default 0,
 counted_cash numeric(14,2) not null default 0,
 expected_transfer numeric(14,2) not null default 0,
 counted_transfer numeric(14,2) not null default 0,
 expected_card numeric(14,2) not null default 0,
 counted_card numeric(14,2) not null default 0,
 notes text,
 review_note text,
 created_at timestamptz not null default now(),
 reviewed_at timestamptz,
 check (period_end>=period_start),
 check ((status='submitted' and reviewed_by is null and reviewed_at is null) or (status<>'submitted' and reviewed_by is not null and reviewed_at is not null)),
 unique (business_id,period_start,period_end)
);
create index if not exists cash_reconciliations_business_period_idx on public.cash_reconciliations (business_id,period_start desc);

create table if not exists public.business_security_settings (
 business_id uuid primary key references public.traders(id) on delete cascade,
 staff_access_enabled boolean not null default false,
 lender_access_enabled boolean not null default false,
 require_permanent_owner boolean not null default true,
 require_maker_checker boolean not null default true,
 require_daily_reconciliation boolean not null default true,
 staff_access_ready boolean not null default false,
 lender_access_ready boolean not null default false,
 updated_at timestamptz not null default now(),
 updated_by uuid references auth.users(id) on delete set null
);

create or replace function public.initialize_business_security_settings()
returns trigger language plpgsql set search_path='' as $
begin
 insert into public.business_security_settings(business_id) values(new.id) on conflict(business_id) do nothing;
 return new;
end; $;
drop trigger if exists traders_initialize_security_settings on public.traders;
create trigger traders_initialize_security_settings after insert on public.traders
for each row execute function public.initialize_business_security_settings();
insert into public.business_security_settings(business_id) select id from public.traders on conflict(business_id) do nothing;

alter table public.business_memberships enable row level security;
alter table public.business_event_heads enable row level security;
alter table public.business_events enable row level security;
alter table public.approval_requests enable row level security;
alter table public.cash_reconciliations enable row level security;
alter table public.business_security_settings enable row level security;

drop policy if exists business_memberships_read_self on public.business_memberships;
create policy business_memberships_read_self on public.business_memberships for select to authenticated
using (coalesce((select (auth.jwt()->>'is_anonymous')::boolean),true)=false and (business_id=(select auth.uid()) or user_id=(select auth.uid())));
drop policy if exists business_events_read_member on public.business_events;
create policy business_events_read_member on public.business_events for select to authenticated
using (
 coalesce((select (auth.jwt()->>'is_anonymous')::boolean),true)=false
 and (
  business_id=(select auth.uid())
  or exists(select 1 from public.business_memberships m join public.business_security_settings s on s.business_id=m.business_id
   where m.business_id=business_events.business_id and m.user_id=(select auth.uid()) and m.status='active' and s.staff_access_enabled=true
   and (m.role in ('manager','auditor') or (m.role='lender' and s.lender_access_enabled=true) or (m.role='cashier' and business_events.actor_user_id=(select auth.uid()))))
 )
);
drop policy if exists approvals_read_member on public.approval_requests;
create policy approvals_read_member on public.approval_requests for select to authenticated
using (
 coalesce((select (auth.jwt()->>'is_anonymous')::boolean),true)=false
 and (
  business_id=(select auth.uid())
  or exists(select 1 from public.business_memberships m join public.business_security_settings s on s.business_id=m.business_id
   where m.business_id=approval_requests.business_id and m.user_id=(select auth.uid()) and m.status='active' and s.staff_access_enabled=true
   and (m.role in ('manager','auditor') or (m.role='cashier' and approval_requests.requested_by=(select auth.uid()))))
 )
);
drop policy if exists reconciliations_read_member on public.cash_reconciliations;
create policy reconciliations_read_member on public.cash_reconciliations for select to authenticated
using (
 coalesce((select (auth.jwt()->>'is_anonymous')::boolean),true)=false
 and (
  business_id=(select auth.uid())
  or exists(select 1 from public.business_memberships m join public.business_security_settings s on s.business_id=m.business_id
   where m.business_id=cash_reconciliations.business_id and m.user_id=(select auth.uid()) and m.status='active' and s.staff_access_enabled=true
   and (m.role in ('manager','auditor') or (m.role='lender' and s.lender_access_enabled=true)))
 )
);
drop policy if exists business_security_settings_read_owner on public.business_security_settings;
create policy business_security_settings_read_owner on public.business_security_settings for select to authenticated
using (coalesce((select (auth.jwt()->>'is_anonymous')::boolean),true)=false and (business_id=(select auth.uid()) or exists(select 1 from public.business_memberships m where m.business_id=business_security_settings.business_id and m.user_id=(select auth.uid()) and m.status='active')));

revoke all on public.business_memberships,public.business_event_heads,public.business_events,public.approval_requests,public.cash_reconciliations,public.business_security_settings from anon,authenticated;
grant select on public.business_memberships,public.business_events,public.approval_requests,public.cash_reconciliations,public.business_security_settings to authenticated;
revoke insert,update,delete,truncate,references,trigger on public.business_memberships,public.business_event_heads,public.business_events,public.approval_requests,public.cash_reconciliations,public.business_security_settings from anon,authenticated;

create or replace function public.prevent_receipt_mutation() returns trigger language plpgsql set search_path='' as $$
begin
 if pg_trigger_depth()<=1 then raise exception 'receipt_records_are_immutable_use_an_approved_correction'; end if;
 if tg_op='DELETE' then return old; end if;
 return new;
end; $$;
drop trigger if exists receipts_immutable_guard on public.receipts;
create trigger receipts_immutable_guard before update or delete on public.receipts for each row execute function public.prevent_receipt_mutation();

alter table public.receipts
 add column if not exists created_by uuid references auth.users(id) on delete set null,
 add column if not exists source_channel text not null default 'legacy_import',
 add column if not exists record_integrity_status text not null default 'legacy_unverified',
 add column if not exists payment_evidence text not null default 'legacy_unknown',
 add column if not exists server_received_at timestamptz;
alter table public.receipts add constraint receipts_source_channel_check check (source_channel in ('touch','keypad','sms','ussd','printer','admin','import','legacy_import'));
alter table public.receipts add constraint receipts_integrity_status_check check (record_integrity_status in ('legacy_unverified','server_received','disputed','corrected','voided'));
alter table public.receipts add constraint receipts_payment_evidence_check check (payment_evidence in ('legacy_unknown','staff_reported','provider_verified','bank_reconciled','independently_reviewed'));
alter table public.receipts alter column source_channel set default 'touch';
alter table public.receipts alter column record_integrity_status set default 'server_received';
alter table public.receipts alter column payment_evidence set default 'staff_reported';
create index if not exists receipts_business_actor_idx on public.receipts(trader_id,created_by,issued_at desc);
create index if not exists receipts_integrity_status_idx on public.receipts(trader_id,record_integrity_status,issued_at desc);

create or replace function public.append_business_event(
 p_business_id uuid,p_actor_user_id uuid,p_family text,p_action text,p_entity_type text,
 p_entity_id text default null,p_amount numeric default null,p_source text default 'touch',
 p_details jsonb default '{}'::jsonb,p_request_id text default null
) returns uuid language plpgsql security definer set search_path='' as $$
declare
 v_sequence bigint; v_previous text; v_hash text; v_id uuid; v_time timestamptz:=clock_timestamp();
 v_payload jsonb; v_role text:=coalesce(auth.jwt()->>'role','');
begin
 if p_business_id is null or p_actor_user_id is null then raise exception 'business_and_actor_required'; end if;
 if v_role<>'service_role' and pg_trigger_depth()=0 and (select auth.uid()) is distinct from p_actor_user_id then raise exception 'actor_mismatch'; end if;
 if not (p_actor_user_id=p_business_id or exists(select 1 from public.business_memberships m where m.business_id=p_business_id and m.user_id=p_actor_user_id and m.status='active')) then raise exception 'actor_not_active_for_business'; end if;
 if p_family not in ('financial','security','operational') then raise exception 'invalid_event_family'; end if;
 if p_source not in ('touch','keypad','sms','ussd','printer','admin','system','import') then raise exception 'invalid_event_source'; end if;
 if p_request_id is not null then select e.id into v_id from public.business_events e where e.business_id=p_business_id and e.request_id=p_request_id; if v_id is not null then return v_id; end if; end if;
 insert into public.business_event_heads(business_id) values(p_business_id) on conflict(business_id) do nothing;
 select h.last_sequence,h.last_hash into v_sequence,v_previous from public.business_event_heads h where h.business_id=p_business_id for update;
 v_sequence:=v_sequence+1; v_id:=gen_random_uuid();
 v_payload:=jsonb_build_object('id',v_id,'business_id',p_business_id,'sequence',v_sequence,'actor_user_id',p_actor_user_id,'family',p_family,'action',p_action,'entity_type',p_entity_type,'entity_id',p_entity_id,'amount',p_amount,'currency','NGN','source',p_source,'request_id',p_request_id,'details',coalesce(p_details,'{}'::jsonb),'occurred_at',v_time);
 v_hash:=encode(extensions.digest(convert_to(v_previous||'|'||v_payload::text,'UTF8'),'sha256'),'hex');
 insert into public.business_events(id,business_id,sequence,actor_user_id,family,action,entity_type,entity_id,amount,currency,source,request_id,details,occurred_at,previous_hash,event_hash)
 values(v_id,p_business_id,v_sequence,p_actor_user_id,p_family,p_action,p_entity_type,p_entity_id,p_amount,'NGN',p_source,p_request_id,coalesce(p_details,'{}'::jsonb),v_time,v_previous,v_hash);
 update public.business_event_heads set last_sequence=v_sequence,last_hash=v_hash,updated_at=v_time where business_id=p_business_id;
 return v_id;
end; $$;
revoke all on function public.append_business_event(uuid,uuid,text,text,text,text,numeric,text,jsonb,text) from public,anon,authenticated;
grant execute on function public.append_business_event(uuid,uuid,text,text,text,text,numeric,text,jsonb,text) to service_role;

create or replace function public.audit_receipt_insert() returns trigger language plpgsql security definer set search_path='' as $$
begin
 perform public.append_business_event(new.trader_id,coalesce(new.created_by,new.trader_id),'financial','sale_recorded','receipt',new.id::text,new.total,
 case when new.source_channel in ('touch','keypad','sms','ussd','printer','admin','import') then new.source_channel else 'import' end,
 jsonb_build_object('doc_no',new.doc_no,'kind',new.kind,'items_count',jsonb_array_length(new.items),'payment_method',new.pay_method,'payment_evidence',new.payment_evidence,'record_integrity_status',new.record_integrity_status,'issued_at',new.issued_at,'server_received_at',coalesce(new.server_received_at,clock_timestamp())),
 'receipt:'||new.id::text);
 return new;
end; $$;
revoke all on function public.audit_receipt_insert() from public,anon,authenticated;
drop trigger if exists receipts_audit_insert on public.receipts;
create trigger receipts_audit_insert after insert on public.receipts for each row execute function public.audit_receipt_insert();

create or replace function public.reject_immutable_event_change() returns trigger language plpgsql set search_path='' as $$
begin raise exception 'business_events_are_append_only'; end; $$;
drop trigger if exists business_events_immutable on public.business_events;
create trigger business_events_immutable before update or delete on public.business_events for each row execute function public.reject_immutable_event_change();

comment on table public.business_events is 'Append-only, per-business hash-chained audit and financial event ledger. Hash chain detects tampering but does not replace independent backups/checkpoints.';
comment on table public.business_memberships is 'Staff and read-only lender membership. Mutations must go through authenticated server workflows.';
comment on table public.approval_requests is 'Maker-checker approval queue for refunds, voids, overrides, corrections and adjustments.';
comment on table public.cash_reconciliations is 'Submitted and independently reviewed cash/transfer/card reconciliations.';
comment on column public.receipts.record_integrity_status is 'server_received confirms server receipt and structural checks; it does not prove the customer paid.';

-- Retain financial records and actor attribution when an auth account is closed.
alter table public.traders drop constraint if exists traders_id_fkey;
alter table public.traders add constraint traders_id_fkey foreign key(id) references auth.users(id) on delete restrict;
alter table public.receipts drop constraint if exists receipts_trader_id_fkey;
alter table public.receipts add constraint receipts_trader_id_fkey foreign key(trader_id) references public.traders(id) on delete restrict;
alter table public.receipts drop constraint if exists receipts_created_by_fkey;
alter table public.receipts add constraint receipts_created_by_fkey foreign key(created_by) references auth.users(id) on delete restrict;
alter table public.business_events drop constraint if exists business_events_business_id_fkey;
alter table public.business_events add constraint business_events_business_id_fkey foreign key(business_id) references public.traders(id) on delete restrict;
alter table public.business_events drop constraint if exists business_events_actor_user_id_fkey;
alter table public.business_events add constraint business_events_actor_user_id_fkey foreign key(actor_user_id) references auth.users(id) on delete restrict;
alter table public.business_event_heads drop constraint if exists business_event_heads_business_id_fkey;
alter table public.business_event_heads add constraint business_event_heads_business_id_fkey foreign key(business_id) references public.traders(id) on delete restrict;
alter table public.business_memberships drop constraint if exists business_memberships_business_id_fkey;
alter table public.business_memberships add constraint business_memberships_business_id_fkey foreign key(business_id) references public.traders(id) on delete restrict;
alter table public.approval_requests drop constraint if exists approval_requests_business_id_fkey;
alter table public.approval_requests add constraint approval_requests_business_id_fkey foreign key(business_id) references public.traders(id) on delete restrict;
alter table public.cash_reconciliations drop constraint if exists cash_reconciliations_business_id_fkey;
alter table public.cash_reconciliations add constraint cash_reconciliations_business_id_fkey foreign key(business_id) references public.traders(id) on delete restrict;
