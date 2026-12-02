-- Admin-only decisions for withdrawals held for manual review.
-- Approval prepares one payout submission; reversal returns the exact reserved
-- amount to the withdrawable wallet; seizure retains the reserve and blocks
-- further withdrawals from the wallet.

create table if not exists public.withdrawal_admin_actions_v1 (
  id bigint generated always as identity primary key,
  reference text not null unique,
  action text not null check (action in ('approved', 'reversed', 'seized')),
  admin_user_id text not null,
  created_at timestamptz not null default now()
);

revoke all on public.withdrawal_admin_actions_v1 from public, anon, authenticated;
grant select, insert on public.withdrawal_admin_actions_v1 to service_role;

create or replace function public.admin_prepare_manual_withdrawal_approval_v1(
  p_reference text,
  p_admin_user_id text
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog
as $function$
declare
  v_withdrawal public.withdrawals%rowtype;
begin
  select * into v_withdrawal from public.withdrawals where reference = p_reference for update;
  if not found then raise exception using errcode = 'P0002', message = 'WITHDRAWAL_NOT_FOUND'; end if;
  if v_withdrawal.status not in ('manual_review', 'reserved') then raise exception using errcode = '55000', message = 'WITHDRAWAL_NOT_IN_MANUAL_REVIEW'; end if;
  if v_withdrawal.status = 'reserved' and coalesce(v_withdrawal.amount, 0) < 2000000 then raise exception using errcode = '55000', message = 'WITHDRAWAL_NOT_HIGH_VALUE'; end if;
  if v_withdrawal.provider_transaction_id is not null
     or coalesce(v_withdrawal.provider_status, '') ~* '(submission|submitted|unknown|ambiguous|uncertain)' then
    raise exception using errcode = '55000', message = 'WITHDRAWAL_PROVIDER_STATE_UNCERTAIN';
  end if;

  update public.withdrawals
  set status = 'reserved', provider_status = null, updated_at = now()
  where id = v_withdrawal.id;
  update public.wallet_transactions
  set status = 'pending', metadata = coalesce(metadata, '{}'::jsonb) || jsonb_build_object('admin_approved_at', now(), 'admin_approved_by', p_admin_user_id), updated_at = now()
  where reference = p_reference and type = 'withdraw';
  insert into public.withdrawal_admin_actions_v1(reference, action, admin_user_id)
  values (p_reference, 'approved', p_admin_user_id)
  on conflict (reference) do update set action = excluded.action, admin_user_id = excluded.admin_user_id, created_at = now();
  return jsonb_build_object('success', true, 'reference', p_reference, 'amount', v_withdrawal.amount, 'fee', coalesce(v_withdrawal.fee, 0), 'bank_code', v_withdrawal.bank_code, 'account_number', v_withdrawal.account_number);
end
$function$;

create or replace function public.admin_return_withdrawal_to_manual_review_v1(
  p_reference text,
  p_reason text
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog
as $function$
begin
  update public.withdrawals set status = 'manual_review', provider_status = p_reason, updated_at = now() where reference = p_reference and status = 'reserved';
  update public.wallet_transactions set status = 'manual_review', metadata = coalesce(metadata, '{}'::jsonb) || jsonb_build_object('manual_review', true, 'admin_review_reason', p_reason), updated_at = now() where reference = p_reference and type = 'withdraw';
  return jsonb_build_object('success', true);
end
$function$;

create or replace function public.admin_reverse_manual_withdrawal_v1(
  p_reference text,
  p_admin_user_id text
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog
as $function$
declare
  v_withdrawal public.withdrawals%rowtype;
  v_refund numeric;
  v_balance_after numeric;
begin
  select * into v_withdrawal from public.withdrawals where reference = p_reference for update;
  if not found then raise exception using errcode = 'P0002', message = 'WITHDRAWAL_NOT_FOUND'; end if;
  if v_withdrawal.status not in ('manual_review', 'reserved') then raise exception using errcode = '55000', message = 'WITHDRAWAL_NOT_IN_MANUAL_REVIEW'; end if;
  if v_withdrawal.status = 'reserved' and coalesce(v_withdrawal.amount, 0) < 2000000 then raise exception using errcode = '55000', message = 'WITHDRAWAL_NOT_HIGH_VALUE'; end if;
  if v_withdrawal.provider_transaction_id is not null
     or coalesce(v_withdrawal.provider_status, '') ~* '(submission|submitted|unknown|ambiguous|uncertain)' then
    raise exception using errcode = '55000', message = 'WITHDRAWAL_PROVIDER_STATE_UNCERTAIN';
  end if;

  v_refund := v_withdrawal.amount + coalesce(v_withdrawal.fee, 0);
  update public.profiles
  set balance = coalesce(balance, 0) + v_refund,
      withdrawable_balance = coalesce(withdrawable_balance, 0) + v_refund,
      updated_at = now()
  where clerk_id = v_withdrawal.user_id
  returning balance into v_balance_after;
  if not found then raise exception using errcode = 'P0002', message = 'PROFILE_NOT_FOUND'; end if;

  update public.withdrawals set status = 'reversed', provider_status = 'admin_reversed_to_wallet', refunded_at = now(), updated_at = now() where id = v_withdrawal.id;
  update public.wallet_transactions set status = 'failed', balance_after = v_balance_after, metadata = coalesce(metadata, '{}'::jsonb) || jsonb_build_object('admin_reversed_at', now(), 'admin_reversed_by', p_admin_user_id, 'refund_amount', v_refund), updated_at = now() where reference = p_reference and type = 'withdraw';
  insert into public.withdrawal_admin_actions_v1(reference, action, admin_user_id) values (p_reference, 'reversed', p_admin_user_id);
  return jsonb_build_object('success', true, 'reference', p_reference, 'refunded_amount', v_refund, 'balance_after', v_balance_after);
end
$function$;

create or replace function public.admin_seize_manual_withdrawal_v1(
  p_reference text,
  p_admin_user_id text
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog
as $function$
declare
  v_withdrawal public.withdrawals%rowtype;
begin
  select * into v_withdrawal from public.withdrawals where reference = p_reference for update;
  if not found then raise exception using errcode = 'P0002', message = 'WITHDRAWAL_NOT_FOUND'; end if;
  if v_withdrawal.status not in ('manual_review', 'reserved') then raise exception using errcode = '55000', message = 'WITHDRAWAL_NOT_IN_MANUAL_REVIEW'; end if;
  if v_withdrawal.status = 'reserved' and coalesce(v_withdrawal.amount, 0) < 2000000 then raise exception using errcode = '55000', message = 'WITHDRAWAL_NOT_HIGH_VALUE'; end if;
  if v_withdrawal.provider_transaction_id is not null
     or coalesce(v_withdrawal.provider_status, '') ~* '(submission|submitted|unknown|ambiguous|uncertain)' then
    raise exception using errcode = '55000', message = 'WITHDRAWAL_PROVIDER_STATE_UNCERTAIN';
  end if;

  update public.profiles set wallet_withdrawal_hold = true, updated_at = now() where clerk_id = v_withdrawal.user_id;
  update public.withdrawals set status = 'seized', provider_status = 'admin_seized_wallet_blocked', updated_at = now() where id = v_withdrawal.id;
  update public.wallet_transactions set status = 'seized', metadata = coalesce(metadata, '{}'::jsonb) || jsonb_build_object('admin_seized_at', now(), 'admin_seized_by', p_admin_user_id, 'wallet_withdrawal_hold', true), updated_at = now() where reference = p_reference and type = 'withdraw';
  insert into public.withdrawal_admin_actions_v1(reference, action, admin_user_id) values (p_reference, 'seized', p_admin_user_id);
  return jsonb_build_object('success', true, 'reference', p_reference, 'seized_amount', v_withdrawal.amount + coalesce(v_withdrawal.fee, 0));
end
$function$;

revoke all on function public.admin_prepare_manual_withdrawal_approval_v1(text, text) from public, anon, authenticated;
revoke all on function public.admin_return_withdrawal_to_manual_review_v1(text, text) from public, anon, authenticated;
revoke all on function public.admin_reverse_manual_withdrawal_v1(text, text) from public, anon, authenticated;
revoke all on function public.admin_seize_manual_withdrawal_v1(text, text) from public, anon, authenticated;
grant execute on function public.admin_prepare_manual_withdrawal_approval_v1(text, text) to service_role;
grant execute on function public.admin_return_withdrawal_to_manual_review_v1(text, text) to service_role;
grant execute on function public.admin_reverse_manual_withdrawal_v1(text, text) to service_role;
grant execute on function public.admin_seize_manual_withdrawal_v1(text, text) to service_role;
