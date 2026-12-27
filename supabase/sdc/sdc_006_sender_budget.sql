-- Phase 8E. Sender-wide conservative INR budget. Apply only to the approved development project.
begin;

create table if not exists public.sdc_sender_budget_approvals (
  phone_number_id text primary key check (phone_number_id ~ '^[1-9][0-9]{0,39}$'),
  waba_id text not null check (waba_id ~ '^[1-9][0-9]{0,39}$'),
  account_id uuid not null,
  enabled boolean not null default false,
  approval_ref text not null check (length(trim(approval_ref)) between 8 and 200),
  approved_by text not null check (length(trim(approved_by)) between 1 and 120),
  rate_card_ref text not null check (length(trim(rate_card_ref)) between 8 and 300),
  approved_at timestamptz not null default now(),
  expires_at timestamptz not null,
  daily_micros bigint not null check (daily_micros between 1 and 100000000000),
  monthly_micros bigint not null check (monthly_micros between daily_micros and 100000000000),
  service_ceiling_micros bigint not null check (service_ceiling_micros between 1 and daily_micros),
  features text[] not null default '{}'
    check (features <@ array['manual_text','manual_media']::text[] and array_position(features, null) is null),
  check (expires_at > approved_at and expires_at <= approved_at + interval '7 days')
);

create table if not exists public.sdc_sender_budget_attempts (
  id uuid primary key default gen_random_uuid(),
  phone_number_id text not null references public.sdc_sender_budget_approvals(phone_number_id),
  account_id uuid not null,
  request_key text not null check (length(request_key) between 8 and 250),
  feature text not null check (feature in ('manual_text','manual_media')),
  approval_ref text not null,
  approved_by text not null,
  rate_card_ref text not null,
  reserved_micros bigint not null check (reserved_micros > 0),
  reserved_at timestamptz not null default now(),
  meta_message_id text,
  delivered_at timestamptz,
  pricing_category text,
  reported_billable boolean,
  unique (phone_number_id, request_key)
);

create index if not exists sdc_sender_budget_unsettled
  on public.sdc_sender_budget_attempts (phone_number_id, reserved_at) where delivered_at is null;
create index if not exists sdc_sender_budget_delivery
  on public.sdc_sender_budget_attempts (phone_number_id, delivered_at) where delivered_at is not null;
create unique index if not exists sdc_sender_budget_meta
  on public.sdc_sender_budget_attempts (phone_number_id, meta_message_id) where meta_message_id is not null;

alter table public.sdc_sender_budget_approvals enable row level security;
alter table public.sdc_sender_budget_attempts enable row level security;
revoke all on public.sdc_sender_budget_approvals, public.sdc_sender_budget_attempts from public, anon, authenticated, service_role;
grant select on public.sdc_sender_budget_approvals, public.sdc_sender_budget_attempts to service_role;

-- Pending, timed-out and unacknowledged reservations count across period boundaries.
-- Delivered attempts count at their signed delivery date, using the approved ceiling.
--
-- Re-applying this file once sdc_007 or later is installed keeps their definitions: these two functions are
-- created only while the schema is still at the sdc_006 level (no template ceiling column), so a re-run can
-- neither fail on the later usage shape nor downgrade a later reservation rule. Tables, indexes and grants
-- above and below are idempotent and re-applied every time.
do $sdc006$
begin
  if exists (select 1 from information_schema.columns where table_schema = 'public'
               and table_name = 'sdc_sender_budget_approvals' and column_name = 'template_ceiling_micros') then
    raise notice 'sdc_006: sender budget functions are superseded by a later migration; kept unchanged';
    return;
  end if;
  execute $fn$
create or replace function public.sdc_sender_budget_usage(p_phone text, p_account uuid)
returns table (daily_used bigint, monthly_used bigint, unresolved bigint, attempts bigint,
               daily_limit bigint, monthly_limit bigint, enabled boolean, expires_at timestamptz, features text[],
               service_ceiling bigint, waba_id text)
language sql stable security definer set search_path = ''
as $$
  select coalesce(sum(a.reserved_micros) filter (where a.delivered_at is null or
           a.delivered_at >= date_trunc('day', now() at time zone 'Asia/Kolkata') at time zone 'Asia/Kolkata'),0)::bigint,
         coalesce(sum(a.reserved_micros),0)::bigint,
         count(a.id) filter (where a.delivered_at is null), count(a.id),
         p.daily_micros, p.monthly_micros, p.enabled, p.expires_at, p.features, p.service_ceiling_micros, p.waba_id
  from public.sdc_sender_budget_approvals p
  left join public.sdc_sender_budget_attempts a on a.phone_number_id = p.phone_number_id
    and (a.delivered_at is null or
         a.delivered_at >= date_trunc('month', now() at time zone 'Asia/Kolkata') at time zone 'Asia/Kolkata')
  where p.phone_number_id = p_phone and p.account_id = p_account
  group by p.phone_number_id;
$$
$fn$;
  execute $fn$
create or replace function public.sdc_reserve_sender_budget(
  p_phone text, p_waba text, p_account uuid, p_key text, p_feature text
) returns uuid language plpgsql security definer set search_path = ''
as $$
declare
  v_policy public.sdc_sender_budget_approvals%rowtype;
  v_usage record;
  v_id uuid;
begin
  -- Lock the physical sender, including competing API keys, users and request paths.
  select * into v_policy from public.sdc_sender_budget_approvals
    where phone_number_id = p_phone for update;
  if not found or not v_policy.enabled or v_policy.expires_at <= clock_timestamp()
     or v_policy.approved_at > clock_timestamp() or v_policy.account_id is distinct from p_account
     or v_policy.waba_id is distinct from p_waba or p_key is null or p_feature is null
     or not (p_feature = any(v_policy.features))
  then return null; end if;

  select * into v_usage from public.sdc_sender_budget_usage(p_phone, p_account);
  if not found or v_usage.daily_used + v_policy.service_ceiling_micros > v_policy.daily_micros
     or v_usage.monthly_used + v_policy.service_ceiling_micros > v_policy.monthly_micros
  then return null; end if;

  insert into public.sdc_sender_budget_attempts (phone_number_id, account_id, request_key, feature,
      approval_ref, approved_by, rate_card_ref, reserved_micros)
    values (p_phone, p_account, p_key, p_feature, v_policy.approval_ref,
      v_policy.approved_by, v_policy.rate_card_ref, v_policy.service_ceiling_micros)
    on conflict (phone_number_id, request_key) do nothing returning id into v_id;
  return v_id;
end;
$$
$fn$;
end $sdc006$;

create or replace function public.sdc_observe_sender_delivery(
  p_id uuid, p_phone text, p_account uuid, p_message text, p_delivered_at timestamptz,
  p_category text, p_billable boolean
) returns void language plpgsql security definer set search_path = ''
as $$
begin
  perform 1 from public.sdc_sender_budget_approvals
    where phone_number_id = p_phone and account_id = p_account for update;
  if not found then return; end if;
  update public.sdc_sender_budget_attempts
     set meta_message_id = p_message,
         delivered_at = greatest(p_delivered_at, reserved_at),
         pricing_category = left(p_category, 40),
         reported_billable = p_billable
   where id = p_id and phone_number_id = p_phone and account_id = p_account
     and (meta_message_id is null or meta_message_id = p_message) and delivered_at is null
     and p_delivered_at >= reserved_at - interval '5 minutes'
     and p_delivered_at <= clock_timestamp() + interval '5 minutes'
     and p_message like 'wamid.%';
end;
$$;

revoke all on function public.sdc_sender_budget_usage(text, uuid) from public, anon, authenticated;
revoke all on function public.sdc_reserve_sender_budget(text, text, uuid, text, text) from public, anon, authenticated;
revoke all on function public.sdc_observe_sender_delivery(uuid, text, uuid, text, timestamptz, text, boolean) from public, anon, authenticated;
grant execute on function public.sdc_sender_budget_usage(text, uuid) to service_role;
grant execute on function public.sdc_reserve_sender_budget(text, text, uuid, text, text) to service_role;
grant execute on function public.sdc_observe_sender_delivery(uuid, text, uuid, text, timestamptz, text, boolean) to service_role;
commit;
