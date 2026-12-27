-- Phase 9G. Guarded external AI for staff-reviewed inbox drafts. Apply only to the approved development
-- project, after the upstream AI migrations (029, 030, 046) and sdc_001, under the same approval as sdc_006.
-- Additive and idempotent; service role only. Independent of the WhatsApp sender budget (sdc_006 to sdc_009).
--
--   sdc_ai_budget_approvals     operator-approved provider, model, pricing, token limits and daily/monthly
--                               token and spend caps per account and provider. Written only by the operator.
--   sdc_ai_budget_attempts      one durable reservation per staff request (unique request key per account).
--   sdc_ai_assist_settings      per-account feature switches and the emergency pause (clinic admins).
--   sdc_ai_knowledge_approvals  knowledge documents approved as non-clinical clinic knowledge, bound to the
--                               SHA-256 of the approved content (an edited document needs a new approval).
--
-- Reservation: the worst case (estimated input tokens at the approved input price plus the approved maximum
-- output at the output price) is held under a row lock before any provider request. Success settles the
-- provider-reported usage at the prices copied into the attempt, or the full hold when usage is not reported.
-- A definite refusal releases the hold. An unknown outcome keeps the full hold until an operator settles it
-- from the provider's billing record. Holds that are not resolved count in every period.
begin;

create table if not exists public.sdc_ai_budget_approvals (
  account_id uuid not null,
  provider text not null check (provider in ('openai','anthropic')),
  model text not null check (model ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$'),
  enabled boolean not null default false,
  paused boolean not null default false,
  execution_mode text not null default 'mock' check (execution_mode in ('mock','external')),
  data_processing_ref text check (data_processing_ref is null or length(trim(data_processing_ref)) between 8 and 300),
  approval_ref text not null check (length(trim(approval_ref)) between 8 and 200),
  approved_by text not null check (length(trim(approved_by)) between 1 and 120),
  rate_card_ref text not null check (length(trim(rate_card_ref)) between 8 and 300),
  currency text not null check (currency in ('USD','INR')),
  input_micros_per_mtok bigint not null check (input_micros_per_mtok between 1 and 10000000000),
  output_micros_per_mtok bigint not null check (output_micros_per_mtok between 1 and 10000000000),
  max_input_tokens integer not null check (max_input_tokens between 256 and 32000),
  max_output_tokens integer not null check (max_output_tokens between 32 and 4096),
  daily_tokens bigint not null check (daily_tokens between 1 and 100000000),
  monthly_tokens bigint not null check (monthly_tokens between daily_tokens and 1000000000),
  daily_micros bigint not null check (daily_micros between 1 and 100000000000),
  monthly_micros bigint not null check (monthly_micros between daily_micros and 100000000000),
  features text[] not null default '{}',
  approved_at timestamptz not null default now(),
  expires_at timestamptz not null,
  primary key (account_id, provider),
  constraint sdc_ai_budget_features check (features <@ array['reply_suggestion','rewrite','translate']::text[]
    and array_position(features, null) is null),
  constraint sdc_ai_budget_external_dpa check (execution_mode = 'mock' or data_processing_ref is not null),
  constraint sdc_ai_budget_expiry check (expires_at > approved_at and expires_at <= approved_at + interval '31 days')
);

create table if not exists public.sdc_ai_budget_attempts (
  id uuid primary key default gen_random_uuid(),
  account_id uuid not null,
  provider text not null,
  model text not null,
  request_key text not null check (request_key ~ '^[A-Za-z0-9._:-]{16,200}$'),
  feature text not null check (feature in ('reply_suggestion','rewrite','translate')),
  execution_mode text not null check (execution_mode in ('mock','external')),
  requested_by uuid,
  conversation_id uuid,
  approval_ref text not null,
  rate_card_ref text not null,
  currency text not null,
  input_micros_per_mtok bigint not null,
  output_micros_per_mtok bigint not null,
  reserved_input_tokens integer not null check (reserved_input_tokens > 0),
  reserved_output_tokens integer not null check (reserved_output_tokens > 0),
  reserved_micros bigint not null check (reserved_micros > 0),
  reserved_at timestamptz not null default now(),
  state text not null default 'reserved' check (state in ('reserved','succeeded','released','unknown','settled')),
  input_tokens integer check (input_tokens >= 0),
  output_tokens integer check (output_tokens >= 0),
  usage_reported boolean,
  charged_tokens bigint check (charged_tokens >= 0),
  charged_micros bigint check (charged_micros >= 0),
  outcome_code text check (outcome_code is null or outcome_code ~ '^[a-z_]{1,40}$'),
  finished_at timestamptz,
  settlement_ref text check (settlement_ref is null or length(trim(settlement_ref)) between 8 and 300),
  unique (account_id, request_key),
  foreign key (account_id, provider) references public.sdc_ai_budget_approvals(account_id, provider),
  constraint sdc_ai_budget_attempt_state check (
    (state in ('reserved','unknown') and charged_micros is null and finished_at is null) or
    (state in ('succeeded','released','settled') and charged_micros is not null and charged_tokens is not null
      and finished_at is not null))
);

create index if not exists sdc_ai_budget_unresolved
  on public.sdc_ai_budget_attempts (account_id, provider) where state in ('reserved','unknown');
create index if not exists sdc_ai_budget_finished
  on public.sdc_ai_budget_attempts (account_id, provider, finished_at) where finished_at is not null;

create table if not exists public.sdc_ai_assist_settings (
  account_id uuid primary key,
  reply_suggestion boolean not null default false,
  rewrite boolean not null default false,
  translate boolean not null default false,
  paused boolean not null default false,
  paused_at timestamptz,
  updated_by uuid,
  updated_at timestamptz not null default now()
);

create table if not exists public.sdc_ai_knowledge_approvals (
  document_id uuid primary key references public.ai_knowledge_documents(id) on delete cascade,
  account_id uuid not null,
  category text not null check (category in ('faq','business_hours','services','booking_policy')),
  content_sha256 text not null check (content_sha256 ~ '^[a-f0-9]{64}$'),
  approved_by uuid,
  approved_at timestamptz not null default now()
);
create index if not exists sdc_ai_knowledge_account on public.sdc_ai_knowledge_approvals (account_id);

alter table public.sdc_ai_budget_approvals enable row level security;
alter table public.sdc_ai_budget_attempts enable row level security;
alter table public.sdc_ai_assist_settings enable row level security;
alter table public.sdc_ai_knowledge_approvals enable row level security;
revoke all on public.sdc_ai_budget_approvals, public.sdc_ai_budget_attempts, public.sdc_ai_assist_settings,
  public.sdc_ai_knowledge_approvals from public, anon, authenticated, service_role;
-- Approvals and attempts change only through the operator or the functions below.
grant select on public.sdc_ai_budget_approvals, public.sdc_ai_budget_attempts to service_role;
grant select, insert, update on public.sdc_ai_assist_settings to service_role;
grant select, insert, update, delete on public.sdc_ai_knowledge_approvals to service_role;

-- What an attempt counts: unresolved holds at the full hold in every period, released attempts nothing,
-- finished attempts their charge on their finishing date (India time, like the sender budget).
create or replace function public.sdc_ai_budget_usage(p_account uuid, p_provider text)
returns table (daily_micros_used bigint, monthly_micros_used bigint, daily_tokens_used bigint, monthly_tokens_used bigint,
               held_micros bigint, unresolved bigint, unknown bigint, attempts bigint)
language sql stable security definer set search_path = ''
as $$
  with bounds as (
    select date_trunc('day', now() at time zone 'Asia/Kolkata') at time zone 'Asia/Kolkata' as day_start,
           date_trunc('month', now() at time zone 'Asia/Kolkata') at time zone 'Asia/Kolkata' as month_start
  ), counted as (
    select a.state,
           case when a.state in ('reserved','unknown') then a.reserved_micros else a.charged_micros end as micros,
           case when a.state in ('reserved','unknown') then (a.reserved_input_tokens + a.reserved_output_tokens)::bigint
                else a.charged_tokens end as tokens,
           a.state in ('reserved','unknown') or a.finished_at >= b.day_start as in_day
    from public.sdc_ai_budget_attempts a cross join bounds b
    where a.account_id = p_account and a.provider = p_provider
      and (a.state in ('reserved','unknown') or a.finished_at >= b.month_start)
  )
  select coalesce(sum(micros) filter (where in_day), 0)::bigint, coalesce(sum(micros), 0)::bigint,
         coalesce(sum(tokens) filter (where in_day), 0)::bigint, coalesce(sum(tokens), 0)::bigint,
         coalesce(sum(micros) filter (where state in ('reserved','unknown')), 0)::bigint,
         count(*) filter (where state in ('reserved','unknown')), count(*) filter (where state = 'unknown'), count(*)
  from counted;
$$;

-- Approval and usage per approved provider, for readiness and refusal reasons. No secret is stored here.
create or replace function public.sdc_ai_budget_status(p_account uuid)
returns table (provider text, model text, enabled boolean, paused boolean, execution_mode text,
               has_data_processing_ref boolean, approval_ref text, rate_card_ref text, currency text,
               input_micros_per_mtok bigint, output_micros_per_mtok bigint, max_input_tokens integer,
               max_output_tokens integer, daily_tokens bigint, monthly_tokens bigint, daily_micros bigint,
               monthly_micros bigint, features text[], approved_at timestamptz, expires_at timestamptz,
               daily_micros_used bigint, monthly_micros_used bigint, daily_tokens_used bigint,
               monthly_tokens_used bigint, held_micros bigint, unresolved bigint, unknown bigint, attempts bigint)
language sql stable security definer set search_path = ''
as $$
  select p.provider, p.model, p.enabled, p.paused, p.execution_mode, p.data_processing_ref is not null,
         p.approval_ref, p.rate_card_ref, p.currency, p.input_micros_per_mtok, p.output_micros_per_mtok,
         p.max_input_tokens, p.max_output_tokens, p.daily_tokens, p.monthly_tokens, p.daily_micros, p.monthly_micros,
         p.features, p.approved_at, p.expires_at,
         u.daily_micros_used, u.monthly_micros_used, u.daily_tokens_used, u.monthly_tokens_used,
         u.held_micros, u.unresolved, u.unknown, u.attempts
  from public.sdc_ai_budget_approvals p
  cross join lateral public.sdc_ai_budget_usage(p.account_id, p.provider) u
  where p.account_id = p_account
  order by p.provider;
$$;

create or replace function public.sdc_reserve_ai_budget(
  p_account uuid, p_provider text, p_model text, p_key text, p_feature text, p_execution text,
  p_input_tokens integer, p_user uuid, p_conversation uuid
) returns uuid language plpgsql security definer set search_path = ''
as $$
declare
  v_policy public.sdc_ai_budget_approvals%rowtype;
  v_usage record;
  v_micros bigint;
  v_tokens bigint;
  v_id uuid;
begin
  -- Lock the account's provider approval: every user, request and process reserving against it queues here.
  select * into v_policy from public.sdc_ai_budget_approvals
    where account_id = p_account and provider = p_provider for update;
  if not found or not v_policy.enabled or v_policy.paused or v_policy.expires_at <= clock_timestamp()
     or v_policy.approved_at > clock_timestamp() or v_policy.model is distinct from p_model
     or v_policy.execution_mode is distinct from p_execution
     or (v_policy.execution_mode = 'external' and v_policy.data_processing_ref is null)
     or p_key is null or p_feature is null or not (p_feature = any(v_policy.features))
     or p_input_tokens is null or p_input_tokens < 1 or p_input_tokens > v_policy.max_input_tokens
  then return null; end if;

  v_micros := ceil(p_input_tokens::numeric * v_policy.input_micros_per_mtok / 1000000)::bigint
            + ceil(v_policy.max_output_tokens::numeric * v_policy.output_micros_per_mtok / 1000000)::bigint;
  v_tokens := p_input_tokens::bigint + v_policy.max_output_tokens;

  select * into v_usage from public.sdc_ai_budget_usage(p_account, p_provider);
  if v_usage.daily_micros_used + v_micros > v_policy.daily_micros
     or v_usage.monthly_micros_used + v_micros > v_policy.monthly_micros
     or v_usage.daily_tokens_used + v_tokens > v_policy.daily_tokens
     or v_usage.monthly_tokens_used + v_tokens > v_policy.monthly_tokens
  then return null; end if;

  insert into public.sdc_ai_budget_attempts (account_id, provider, model, request_key, feature, execution_mode,
      requested_by, conversation_id, approval_ref, rate_card_ref, currency, input_micros_per_mtok,
      output_micros_per_mtok, reserved_input_tokens, reserved_output_tokens, reserved_micros)
    values (p_account, p_provider, p_model, p_key, p_feature, p_execution, p_user, p_conversation,
      v_policy.approval_ref, v_policy.rate_card_ref, v_policy.currency, v_policy.input_micros_per_mtok,
      v_policy.output_micros_per_mtok, p_input_tokens, v_policy.max_output_tokens, v_micros)
    on conflict (account_id, request_key) do nothing returning id into v_id;
  return v_id;
end;
$$;

-- Resolves a reservation once. succeeded: the provider answered; reported usage is charged at the prices
-- copied into the attempt, otherwise the full hold. released: a definite refusal before any processing.
-- unknown: the outcome is uncertain; the full hold stays until operator settlement.
create or replace function public.sdc_finish_ai_attempt(
  p_id uuid, p_account uuid, p_outcome text, p_input_tokens integer, p_output_tokens integer, p_code text
) returns text language plpgsql security definer set search_path = ''
as $$
declare
  v_attempt public.sdc_ai_budget_attempts%rowtype;
  v_reported boolean := p_input_tokens is not null and p_output_tokens is not null
    and p_input_tokens >= 0 and p_output_tokens >= 0;
  v_code text := case when p_code ~ '^[a-z_]{1,40}$' then p_code end;
begin
  if p_outcome is null or p_outcome not in ('succeeded','released','unknown') then return null; end if;
  select * into v_attempt from public.sdc_ai_budget_attempts where id = p_id and account_id = p_account;
  if not found then return null; end if;
  -- Same lock order as the reservation.
  perform 1 from public.sdc_ai_budget_approvals
    where account_id = v_attempt.account_id and provider = v_attempt.provider for update;
  if p_outcome = 'released' then
    update public.sdc_ai_budget_attempts
       set state = 'released', charged_micros = 0, charged_tokens = 0, outcome_code = v_code,
           finished_at = clock_timestamp()
     where id = p_id and account_id = p_account and state = 'reserved';
  elsif p_outcome = 'unknown' then
    update public.sdc_ai_budget_attempts set state = 'unknown', outcome_code = v_code
     where id = p_id and account_id = p_account and state = 'reserved';
  else
    update public.sdc_ai_budget_attempts
       set state = 'succeeded', usage_reported = v_reported,
           input_tokens = case when v_reported then p_input_tokens end,
           output_tokens = case when v_reported then p_output_tokens end,
           charged_tokens = case when v_reported then p_input_tokens::bigint + p_output_tokens
                                 else reserved_input_tokens::bigint + reserved_output_tokens end,
           charged_micros = case when v_reported then
               ceil(p_input_tokens::numeric * input_micros_per_mtok / 1000000)::bigint
             + ceil(p_output_tokens::numeric * output_micros_per_mtok / 1000000)::bigint
             else reserved_micros end,
           outcome_code = v_code, finished_at = clock_timestamp()
     where id = p_id and account_id = p_account and state = 'reserved';
  end if;
  if not found then return null; end if;
  return p_outcome;
end;
$$;

-- Operator settlement of a reserved or unknown attempt from the provider's billing or usage record.
-- Not granted to any API role: run it in the SQL editor with the evidence reference.
create or replace function public.sdc_settle_ai_attempt(p_id uuid, p_charged_micros bigint, p_charged_tokens bigint, p_ref text)
returns boolean language plpgsql security definer set search_path = ''
as $$
declare v_attempt public.sdc_ai_budget_attempts%rowtype;
begin
  select * into v_attempt from public.sdc_ai_budget_attempts where id = p_id;
  if not found then return false; end if;
  perform 1 from public.sdc_ai_budget_approvals
    where account_id = v_attempt.account_id and provider = v_attempt.provider for update;
  update public.sdc_ai_budget_attempts
     set state = 'settled', charged_micros = p_charged_micros,
         charged_tokens = coalesce(p_charged_tokens, reserved_input_tokens::bigint + reserved_output_tokens),
         settlement_ref = trim(p_ref), finished_at = clock_timestamp()
   where id = p_id and state in ('reserved','unknown') and reserved_at <= clock_timestamp() - interval '10 minutes'
     and p_charged_micros between 0 and 100000000000
     and (p_charged_tokens is null or p_charged_tokens between 0 and 1000000000)
     and length(trim(coalesce(p_ref, ''))) between 8 and 300;
  return found;
end;
$$;

revoke all on function public.sdc_ai_budget_usage(uuid, text) from public, anon, authenticated;
revoke all on function public.sdc_ai_budget_status(uuid) from public, anon, authenticated;
revoke all on function public.sdc_reserve_ai_budget(uuid, text, text, text, text, text, integer, uuid, uuid) from public, anon, authenticated;
revoke all on function public.sdc_finish_ai_attempt(uuid, uuid, text, integer, integer, text) from public, anon, authenticated;
revoke all on function public.sdc_settle_ai_attempt(uuid, bigint, bigint, text) from public, anon, authenticated, service_role;
grant execute on function public.sdc_ai_budget_usage(uuid, text) to service_role;
grant execute on function public.sdc_ai_budget_status(uuid) to service_role;
grant execute on function public.sdc_reserve_ai_budget(uuid, text, text, text, text, text, integer, uuid, uuid) to service_role;
grant execute on function public.sdc_finish_ai_attempt(uuid, uuid, text, integer, integer, text) to service_role;
commit;
