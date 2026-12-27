-- SDC Phase 9B.2 / 9C / 9D. Additive to sdc_006_sender_budget.sql; apply only to the approved development
-- project, after sdc_006. Adds template and automation budget features, a separate operator-approved template
-- ceiling, acceptance, definite-refusal release, failure observation and operator settlement.
--
-- Rules kept from sdc_006: one row lock per physical sender serialises every reservation; a request key
-- reserves at most once; pending and unknown attempts count across period boundaries; delivery or webhook
-- pricing never refunds. A hold is released only when Meta definitely refused the request (HTTP 4xx, no message
-- created). Unknown outcomes keep the full hold until an operator settles them from the Meta billing record.
begin;

alter table public.sdc_sender_budget_approvals add column if not exists template_ceiling_micros bigint;
alter table public.sdc_sender_budget_attempts
  add column if not exists accepted_at timestamptz,
  add column if not exists released_at timestamptz,
  add column if not exists release_reason text,
  add column if not exists failed_at timestamptz,
  add column if not exists settled_micros bigint,
  add column if not exists settled_at timestamptz,
  add column if not exists settlement_ref text;

-- Re-applying this file once a later migration is installed keeps the later definitions: the feature checks
-- and the reservation function are replaced only below the sdc_009 level (no meta_flow feature), and the
-- usage function only below the sdc_011 level (no marketing ceiling column). A re-run can therefore never
-- narrow a later feature list or downgrade a later reservation rule. Everything else here is idempotent.
create temporary table sdc_007_level on commit drop as
select exists (select 1 from pg_constraint where conrelid = 'public.sdc_sender_budget_approvals'::regclass
                 and conname = 'sdc_sender_budget_features' and pg_get_constraintdef(oid) ~ 'meta_flow') as at_009,
       exists (select 1 from information_schema.columns where table_schema = 'public'
                 and table_name = 'sdc_sender_budget_approvals' and column_name = 'marketing_ceiling_micros') as at_011;

-- Replace the sdc_006 feature checks (and this file's own, on a re-run) with the extended feature list.
do $$
declare c record;
begin
  if (select at_009 from sdc_007_level) then
    raise notice 'sdc_007: feature checks are superseded by a later migration; kept unchanged';
    return;
  end if;
  for c in select conname, conrelid::regclass::text as rel from pg_constraint
    where contype = 'c' and conrelid in ('public.sdc_sender_budget_approvals'::regclass, 'public.sdc_sender_budget_attempts'::regclass)
      and pg_get_constraintdef(oid) ~ 'manual_media'
  loop
    execute format('alter table %s drop constraint %I', c.rel, c.conname);
  end loop;
  alter table public.sdc_sender_budget_approvals
    add constraint sdc_sender_budget_features check (
      features <@ array['manual_text','manual_media','utility_template','welcome','reminder']::text[]
      and array_position(features, null) is null);
  alter table public.sdc_sender_budget_attempts
    add constraint sdc_sender_budget_attempt_feature check (
      feature in ('manual_text','manual_media','utility_template','welcome','reminder'));
end $$;

alter table public.sdc_sender_budget_approvals
  drop constraint if exists sdc_sender_budget_template_ceiling,
  add constraint sdc_sender_budget_template_ceiling check (
    template_ceiling_micros is null or template_ceiling_micros between 1 and daily_micros);

alter table public.sdc_sender_budget_attempts
  drop constraint if exists sdc_sender_budget_attempt_release,
  add constraint sdc_sender_budget_attempt_release check (
    (released_at is null and release_reason is null) or
    (released_at is not null and release_reason in ('meta_rejected') and accepted_at is null
      and meta_message_id is null and delivered_at is null and settled_micros is null)),
  drop constraint if exists sdc_sender_budget_attempt_settlement,
  add constraint sdc_sender_budget_attempt_settlement check (
    (settled_micros is null and settled_at is null and settlement_ref is null) or
    (settled_micros between 0 and reserved_micros and settled_at is not null
      and length(trim(settlement_ref)) between 8 and 300));

-- The usage view changes shape (template ceiling), so it is recreated with its grant.
-- Released attempts never count. A settled attempt counts its settled amount on its settlement date unless
-- it was delivered; every other attempt counts the full reserved ceiling.
do $sdc007$
begin
  if (select at_011 from sdc_007_level) then
    raise notice 'sdc_007: the usage function is superseded by sdc_011; kept unchanged';
    return;
  end if;
  drop function if exists public.sdc_sender_budget_usage(text, uuid);
  execute $fn$
create function public.sdc_sender_budget_usage(p_phone text, p_account uuid)
returns table (daily_used bigint, monthly_used bigint, unresolved bigint, attempts bigint,
               daily_limit bigint, monthly_limit bigint, enabled boolean, expires_at timestamptz, features text[],
               service_ceiling bigint, waba_id text, template_ceiling bigint)
language sql stable security definer set search_path = ''
as $$
  select coalesce(sum(coalesce(a.settled_micros, a.reserved_micros)) filter (where coalesce(a.delivered_at, a.settled_at) is null or
           coalesce(a.delivered_at, a.settled_at) >= date_trunc('day', now() at time zone 'Asia/Kolkata') at time zone 'Asia/Kolkata'),0)::bigint,
         coalesce(sum(coalesce(a.settled_micros, a.reserved_micros)),0)::bigint,
         count(a.id) filter (where a.delivered_at is null and a.settled_at is null), count(a.id),
         p.daily_micros, p.monthly_micros, p.enabled, p.expires_at, p.features, p.service_ceiling_micros, p.waba_id,
         p.template_ceiling_micros
  from public.sdc_sender_budget_approvals p
  left join public.sdc_sender_budget_attempts a on a.phone_number_id = p.phone_number_id and a.released_at is null
    and (coalesce(a.delivered_at, a.settled_at) is null or
         coalesce(a.delivered_at, a.settled_at) >= date_trunc('month', now() at time zone 'Asia/Kolkata') at time zone 'Asia/Kolkata')
  where p.phone_number_id = p_phone and p.account_id = p_account
  group by p.phone_number_id;
$$
$fn$;
end $sdc007$;

-- Templates (manual utility and reminders) reserve the separate template ceiling; a sender without one
-- approved cannot reserve them. Text features, including the in-window welcome, keep the service ceiling.
do $sdc007$
begin
  if (select at_009 from sdc_007_level) then
    raise notice 'sdc_007: the reservation function is superseded by a later migration; kept unchanged';
    return;
  end if;
  execute $fn$
create or replace function public.sdc_reserve_sender_budget(
  p_phone text, p_waba text, p_account uuid, p_key text, p_feature text
) returns uuid language plpgsql security definer set search_path = ''
as $$
declare
  v_policy public.sdc_sender_budget_approvals%rowtype;
  v_usage record;
  v_ceiling bigint;
  v_id uuid;
begin
  select * into v_policy from public.sdc_sender_budget_approvals
    where phone_number_id = p_phone for update;
  if not found or not v_policy.enabled or v_policy.expires_at <= clock_timestamp()
     or v_policy.approved_at > clock_timestamp() or v_policy.account_id is distinct from p_account
     or v_policy.waba_id is distinct from p_waba or p_key is null or p_feature is null
     or not (p_feature = any(v_policy.features))
  then return null; end if;

  v_ceiling := case when p_feature in ('utility_template','reminder') then v_policy.template_ceiling_micros
                    else v_policy.service_ceiling_micros end;
  if v_ceiling is null then return null; end if;

  select * into v_usage from public.sdc_sender_budget_usage(p_phone, p_account);
  if not found or v_usage.daily_used + v_ceiling > v_policy.daily_micros
     or v_usage.monthly_used + v_ceiling > v_policy.monthly_micros
  then return null; end if;

  insert into public.sdc_sender_budget_attempts (phone_number_id, account_id, request_key, feature,
      approval_ref, approved_by, rate_card_ref, reserved_micros)
    values (p_phone, p_account, p_key, p_feature, v_policy.approval_ref,
      v_policy.approved_by, v_policy.rate_card_ref, v_ceiling)
    on conflict (phone_number_id, request_key) do nothing returning id into v_id;
  return v_id;
end;
$$
$fn$;
end $sdc007$;

-- Meta answered 2xx with a message id: links the attempt for reconciliation. The hold is unchanged.
create or replace function public.sdc_accept_sender_attempt(p_id uuid, p_phone text, p_account uuid, p_message text)
returns boolean language plpgsql security definer set search_path = ''
as $$
begin
  perform 1 from public.sdc_sender_budget_approvals
    where phone_number_id = p_phone and account_id = p_account for update;
  if not found or p_message not like 'wamid.%' then return false; end if;
  update public.sdc_sender_budget_attempts
     set meta_message_id = p_message, accepted_at = coalesce(accepted_at, clock_timestamp())
   where id = p_id and phone_number_id = p_phone and account_id = p_account and released_at is null
     and (meta_message_id is null or meta_message_id = p_message);
  return found;
end;
$$;

-- Meta answered a definite 4xx refusal: no message exists, so the hold is released. Never for unknown
-- outcomes, timeouts, 5xx or an accepted message.
create or replace function public.sdc_release_sender_attempt(p_id uuid, p_phone text, p_account uuid)
returns boolean language plpgsql security definer set search_path = ''
as $$
begin
  perform 1 from public.sdc_sender_budget_approvals
    where phone_number_id = p_phone and account_id = p_account for update;
  if not found then return false; end if;
  update public.sdc_sender_budget_attempts
     set released_at = clock_timestamp(), release_reason = 'meta_rejected'
   where id = p_id and phone_number_id = p_phone and account_id = p_account and released_at is null
     and accepted_at is null and meta_message_id is null and delivered_at is null and settled_micros is null
     and reserved_at >= clock_timestamp() - interval '1 hour';
  return found;
end;
$$;

-- A signed `failed` status for an accepted message: recorded for the operator; the hold stays.
create or replace function public.sdc_observe_sender_failure(p_id uuid, p_phone text, p_account uuid, p_message text)
returns void language plpgsql security definer set search_path = ''
as $$
begin
  perform 1 from public.sdc_sender_budget_approvals
    where phone_number_id = p_phone and account_id = p_account for update;
  if not found then return; end if;
  update public.sdc_sender_budget_attempts set failed_at = coalesce(failed_at, clock_timestamp())
   where id = p_id and phone_number_id = p_phone and account_id = p_account and released_at is null
     and meta_message_id = p_message and p_message like 'wamid.%';
end;
$$;

-- Operator settlement from the Meta billing record (Billing Hub / invoice line). Not granted to any API role:
-- run in the SQL editor of the development project. Never above the reserved ceiling; once only.
create or replace function public.sdc_settle_sender_attempt(p_id uuid, p_settled_micros bigint, p_ref text)
returns boolean language plpgsql security definer set search_path = ''
as $$
declare v_phone text;
begin
  select phone_number_id into v_phone from public.sdc_sender_budget_attempts where id = p_id;
  if not found then return false; end if;
  perform 1 from public.sdc_sender_budget_approvals where phone_number_id = v_phone for update;
  update public.sdc_sender_budget_attempts
     set settled_micros = p_settled_micros, settled_at = clock_timestamp(), settlement_ref = trim(p_ref)
   where id = p_id and released_at is null and settled_micros is null
     and p_settled_micros between 0 and reserved_micros and length(trim(coalesce(p_ref, ''))) between 8 and 300;
  return found;
end;
$$;

revoke all on function public.sdc_sender_budget_usage(text, uuid) from public, anon, authenticated;
revoke all on function public.sdc_reserve_sender_budget(text, text, uuid, text, text) from public, anon, authenticated;
revoke all on function public.sdc_accept_sender_attempt(uuid, text, uuid, text) from public, anon, authenticated;
revoke all on function public.sdc_release_sender_attempt(uuid, text, uuid) from public, anon, authenticated;
revoke all on function public.sdc_observe_sender_failure(uuid, text, uuid, text) from public, anon, authenticated;
revoke all on function public.sdc_settle_sender_attempt(uuid, bigint, text) from public, anon, authenticated, service_role;
grant execute on function public.sdc_sender_budget_usage(text, uuid) to service_role;
grant execute on function public.sdc_reserve_sender_budget(text, text, uuid, text, text) to service_role;
grant execute on function public.sdc_accept_sender_attempt(uuid, text, uuid, text) to service_role;
grant execute on function public.sdc_release_sender_attempt(uuid, text, uuid) to service_role;
grant execute on function public.sdc_observe_sender_failure(uuid, text, uuid, text) to service_role;
commit;
