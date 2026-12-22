
-- SwiftSlip NG Staff Spending & Expense Control
-- This is a controlled allowance and expense-review ledger, not a stored-value wallet.
create table if not exists public.staff_spend_wallets (
 id uuid primary key default gen_random_uuid(),
 business_id uuid not null references public.traders(id) on delete cascade,
 membership_id uuid not null references public.business_memberships(id) on delete restrict,
 allocated_budget numeric(14,2) not null check (allocated_budget >= 0),
 daily_limit numeric(14,2) not null default 0 check (daily_limit >= 0),
 spent_total numeric(14,2) not null default 0 check (spent_total >= 0),
 categories text[] not null default '{}',
 active boolean not null default true,
 created_by uuid not null references auth.users(id),
 created_at timestamptz not null default now(),
 updated_at timestamptz not null default now(),
 unique (business_id,membership_id),
 check (spent_total <= allocated_budget)
);
create index if not exists staff_spend_wallets_business_active_idx on public.staff_spend_wallets(business_id,active);
create table if not exists public.staff_spend_expenses (
 id uuid primary key default gen_random_uuid(),
 business_id uuid not null references public.traders(id) on delete cascade,
 wallet_id uuid not null references public.staff_spend_wallets(id) on delete restrict,
 staff_user_id uuid not null references auth.users(id),
 amount numeric(14,2) not null check (amount > 0),
 category text not null check (length(trim(category)) between 2 and 60),
 merchant text not null check (length(trim(merchant)) between 1 and 120),
 purpose text not null check (length(trim(purpose)) between 3 and 500),
 receipt_reference text,
 evidence_note text,
 status text not null default 'pending' check (status in ('pending','approved','rejected')),
 reviewed_by uuid references auth.users(id),
 reviewed_at timestamptz,
 review_note text,
 created_at timestamptz not null default now(),
 check ((status='pending' and reviewed_by is null and reviewed_at is null) or (status<>'pending' and reviewed_by is not null and reviewed_at is not null)),
 check (reviewed_by is null or reviewed_by <> staff_user_id)
);
create index if not exists staff_spend_expenses_business_status_idx on public.staff_spend_expenses(business_id,status,created_at desc);
create index if not exists staff_spend_expenses_wallet_date_idx on public.staff_spend_expenses(wallet_id,created_at desc);
create index if not exists staff_spend_expenses_wallet_reviewed_idx on public.staff_spend_expenses(wallet_id,reviewed_at) where status='approved';
alter table public.staff_spend_wallets enable row level security;
alter table public.staff_spend_expenses enable row level security;
revoke all on public.staff_spend_wallets,public.staff_spend_expenses from anon,authenticated,public;
comment on table public.staff_spend_wallets is 'Authorised spending allowances only; not a deposit account or stored-value wallet. No funds are held or moved by this table.';
comment on table public.staff_spend_expenses is 'Staff-reported business expenses requiring independent review; approval records review, not bank payment.';

create or replace function public.approve_staff_spend(p_expense_id uuid,p_business_id uuid,p_reviewer_id uuid)
returns jsonb language plpgsql security definer set search_path='' as $$
declare e public.staff_spend_expenses%rowtype; w public.staff_spend_wallets%rowtype; v_today numeric(14,2); v_day_start timestamptz;
begin
 select * into e from public.staff_spend_expenses where id=p_expense_id and business_id=p_business_id and status='pending' for update;
 if not found then raise exception 'expense_not_pending'; end if;
 if e.staff_user_id=p_reviewer_id then raise exception 'maker_cannot_approve_own_expense'; end if;
 select * into w from public.staff_spend_wallets where id=e.wallet_id and business_id=p_business_id and active=true for update;
 if not found then raise exception 'spend_wallet_inactive'; end if;
 if w.spent_total+e.amount>w.allocated_budget then raise exception 'wallet_budget_exceeded'; end if;
 v_day_start:=((now() at time zone 'Africa/Lagos')::date::timestamp at time zone 'Africa/Lagos');
 select coalesce(sum(amount),0) into v_today from public.staff_spend_expenses
 where wallet_id=w.id and status='approved' and reviewed_at >= v_day_start;
 if v_today+e.amount>w.daily_limit then raise exception 'daily_spend_limit_exceeded'; end if;
 update public.staff_spend_wallets set spent_total=spent_total+e.amount,updated_at=now() where id=w.id;
 update public.staff_spend_expenses set status='approved',reviewed_by=p_reviewer_id,reviewed_at=now()
 where id=e.id returning * into e;
 perform public.append_business_event(p_business_id,p_reviewer_id,'financial','staff_expense_approved','staff_spend_expense',e.id::text,e.amount,'admin',
 jsonb_build_object('wallet_id',w.id,'staff_user_id',e.staff_user_id,'category',e.category,'merchant',e.merchant,'purpose',e.purpose),'staff-expense-approval:'||e.id::text);
 return jsonb_build_object('expense_id',e.id,'status',e.status,'spent_total',w.spent_total+e.amount,'allocated_budget',w.allocated_budget);
end; $$;
revoke all on function public.approve_staff_spend(uuid,uuid,uuid) from public,anon,authenticated;
grant execute on function public.approve_staff_spend(uuid,uuid,uuid) to service_role;
