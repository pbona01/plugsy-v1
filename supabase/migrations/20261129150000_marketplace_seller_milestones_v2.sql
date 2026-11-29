-- Update marketplace seller milestones to new NGN tiers and track
-- pending admin fulfilment without auto-crediting wallets.
begin;

alter table public.marketplace_seller_milestones
  drop constraint if exists marketplace_seller_milestones_milestone_code_check;

alter table public.marketplace_seller_milestones
  add constraint marketplace_seller_milestones_milestone_code_check
  check (
    milestone_code in (
      'sales_10000',
      'sales_100000',
      'sales_1000000',
      'sales_10000000',
      'sales_50000000',
      'volume_100000000'
    )
  );

alter table public.marketplace_seller_milestones
  add column if not exists reward_summary text,
  add column if not exists cash_reward_amount numeric(12,2) not null default 0 check (cash_reward_amount >= 0),
  add column if not exists fulfilment_status text not null default 'pending_review' check (fulfilment_status in ('pending_review', 'fulfilled')),
  add column if not exists fulfilled_at timestamptz,
  add column if not exists fulfilled_by text references public.profiles(clerk_id) on delete set null,
  add column if not exists fulfilment_note text check (fulfilment_note is null or char_length(fulfilment_note) <= 1000);

commit;
