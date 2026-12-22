
drop function if exists private.approve_staff_spend(uuid,uuid,uuid);
create index if not exists staff_spend_expenses_wallet_reviewed_idx
on public.staff_spend_expenses(wallet_id,reviewed_at) where status='approved';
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
