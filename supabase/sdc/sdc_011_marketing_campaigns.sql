-- ============================================================
-- KareOps Connect (SDC Phase 9H) — guarded marketing campaigns.
--
-- Additive and idempotent. Apply after sdc_002 (contact consent) and sdc_006, sdc_007 and sdc_009 (sender
-- budget), on the development project only, after a backup and approval. Not part of the production order.
-- No upstream table is changed: upstream broadcasts and broadcast_recipients stay as they are.
--
--   sdc_marketing_consent(_events)  explicit marketing consent, separate from WhatsApp (sdc_002) consent.
--                                   Written only through sdc_set_marketing_consent: an opt-in needs recorded
--                                   evidence; an older change never undoes a newer one; a tie is an opt-out.
--                                   A WhatsApp opt-out (STOP) also opts the contact out of marketing, so a
--                                   later START never restores marketing consent by itself.
--   sdc_campaign_settings           per-account emergency pause, approved non-clinical segment tags, the
--                                   frequency cap and the per-account dispatch lease (one dispatcher at a time).
--   sdc_campaigns                   lifecycle, the approval binding and execution state.
--   sdc_campaign_recipients         the approved audience snapshot (one row per contact and revision) and
--                                   durable per-recipient execution state. The request key is derived from
--                                   the row and reserves the send once (sdc_send_reservations, sender budget).
--   sdc_campaign_budget_holds       live campaigns only: the approved maximum spend held from the sender-wide
--                                   budget before start, so manual, automated and other campaign sends
--                                   cannot consume it. Each marketing submission converts part of the hold
--                                   into an ordinary sdc_sender_budget_attempts row (feature
--                                   `marketing_template`), reconciled and settled exactly like other attempts.
--
-- Sender budget changes (sdc_006/sdc_007/sdc_009 rules unchanged): operator-approved
-- `marketing_ceiling_micros` (conservative per-message ceiling) and `marketing_campaign_micros` (per-campaign
-- maximum); the `marketing_template` feature; the usage view also counts the unconsumed part of every
-- active hold in every period; the generic reservation refuses `marketing_template`, which can be reserved
-- only against a running campaign's hold.
--
-- Access: service role only (every route scopes by the authenticated account). Settlement stays operator-only.
-- ============================================================
begin;

-- ------------------------------------------------------------
-- 1. Marketing consent
-- ------------------------------------------------------------
create table if not exists public.sdc_marketing_consent (
  account_id uuid not null references public.accounts(id) on delete cascade,
  contact_id uuid not null references public.contacts(id) on delete cascade,
  status text not null check (status in ('opted_in', 'opted_out')),
  source text not null check (source in ('admin', 'api', 'keyword', 'whatsapp_stop')),
  evidence_method text check (evidence_method is null or evidence_method in
    ('whatsapp_message', 'written_form', 'electronic_form', 'verbal_recorded')),
  evidence_reference text check (evidence_reference is null or char_length(evidence_reference) between 4 and 200),
  captured_by text check (captured_by is null or char_length(captured_by) between 1 and 120),
  changed_at timestamptz not null,
  updated_at timestamptz not null default now(),
  primary key (account_id, contact_id),
  constraint sdc_marketing_consent_evidence check (status <> 'opted_in' or
    (source in ('admin', 'api') and evidence_method is not null and evidence_reference is not null and captured_by is not null))
);
create index if not exists sdc_marketing_consent_opted_in
  on public.sdc_marketing_consent (account_id) where status = 'opted_in';

create table if not exists public.sdc_marketing_consent_events (
  id uuid primary key default gen_random_uuid(),
  account_id uuid not null references public.accounts(id) on delete cascade,
  contact_id uuid not null references public.contacts(id) on delete cascade,
  status text not null check (status in ('opted_in', 'opted_out')),
  source text not null check (source in ('admin', 'api', 'keyword', 'whatsapp_stop')),
  evidence_method text,
  evidence_reference text check (evidence_reference is null or char_length(evidence_reference) <= 200),
  captured_by text check (captured_by is null or char_length(captured_by) <= 120),
  actor text check (actor is null or char_length(actor) <= 120),
  changed_at timestamptz not null,
  applied boolean not null,
  created_at timestamptz not null default now()
);
create index if not exists sdc_marketing_consent_events_contact
  on public.sdc_marketing_consent_events (account_id, contact_id, created_at desc);

create or replace function public.sdc_set_marketing_consent(
  p_account uuid, p_contact uuid, p_status text, p_source text, p_changed_at timestamptz,
  p_method text, p_reference text, p_captured_by text, p_actor text
) returns table (status text, applied boolean)
language plpgsql security definer set search_path = ''
as $$
#variable_conflict use_column
declare
  v_current public.sdc_marketing_consent%rowtype;
  v_applied boolean := false;
begin
  if p_status is null or p_status not in ('opted_in', 'opted_out') or p_source is null
     or p_source not in ('admin', 'api', 'keyword', 'whatsapp_stop') or p_changed_at is null
     or p_changed_at > clock_timestamp() + interval '5 minutes' then
    raise exception 'invalid marketing consent change' using errcode = '22023';
  end if;
  if p_status = 'opted_in' and (p_source not in ('admin', 'api') or p_method is null
     or p_method not in ('whatsapp_message', 'written_form', 'electronic_form', 'verbal_recorded')
     or char_length(coalesce(p_reference, '')) not between 4 and 200
     or char_length(coalesce(p_captured_by, '')) not between 1 and 120) then
    raise exception 'explicit marketing opt-in evidence required' using errcode = '22023';
  end if;
  perform 1 from public.contacts c where c.id = p_contact and c.account_id = p_account;
  if not found then raise exception 'contact not in account' using errcode = 'P0002'; end if;

  -- One writer per contact; the stored change wins unless this one is newer (an opt-out wins a tie).
  perform pg_advisory_xact_lock(hashtextextended('sdc_marketing_consent:' || p_account::text || ':' || p_contact::text, 0));
  select * into v_current from public.sdc_marketing_consent m
    where m.account_id = p_account and m.contact_id = p_contact;
  if not found or p_changed_at > v_current.changed_at or (p_changed_at = v_current.changed_at and p_status = 'opted_out') then
    insert into public.sdc_marketing_consent as m (account_id, contact_id, status, source, evidence_method,
        evidence_reference, captured_by, changed_at, updated_at)
      values (p_account, p_contact, p_status, p_source,
        case when p_status = 'opted_in' then p_method end, case when p_status = 'opted_in' then p_reference end,
        case when p_status = 'opted_in' then p_captured_by end, p_changed_at, clock_timestamp())
      on conflict (account_id, contact_id) do update
        set status = excluded.status, source = excluded.source, evidence_method = excluded.evidence_method,
            evidence_reference = excluded.evidence_reference, captured_by = excluded.captured_by,
            changed_at = excluded.changed_at, updated_at = excluded.updated_at;
    v_applied := true;
  end if;

  insert into public.sdc_marketing_consent_events (account_id, contact_id, status, source, evidence_method,
      evidence_reference, captured_by, actor, changed_at, applied)
    values (p_account, p_contact, p_status, p_source, p_method, left(p_reference, 200), left(p_captured_by, 120),
      left(p_actor, 120), p_changed_at, v_applied);

  return query select m.status, v_applied from public.sdc_marketing_consent m
    where m.account_id = p_account and m.contact_id = p_contact;
end;
$$;

-- A WhatsApp opt-out (sdc_002, any source) is also a marketing opt-out at the same time. It must never block
-- the STOP itself: a failure is reported as a warning (marketing still needs a WhatsApp opt-in to send).
create or replace function public.sdc_marketing_consent_follow_stop()
returns trigger language plpgsql security definer set search_path = ''
as $$
begin
  if new.status = 'opted_out' and (tg_op = 'INSERT' or old.status is distinct from new.status
      or old.changed_at is distinct from new.changed_at) then
    begin
      perform public.sdc_set_marketing_consent(new.account_id, new.contact_id, 'opted_out', 'whatsapp_stop',
        least(new.changed_at, clock_timestamp()), null, null, null, 'whatsapp_consent');
    exception when others then
      raise warning 'sdc marketing consent did not follow a WhatsApp opt-out (%)', sqlstate;
    end;
  end if;
  return null;
end;
$$;
drop trigger if exists sdc_marketing_consent_follow_stop on public.sdc_contact_consent;
create trigger sdc_marketing_consent_follow_stop
  after insert or update on public.sdc_contact_consent
  for each row execute function public.sdc_marketing_consent_follow_stop();

-- ------------------------------------------------------------
-- 2. Campaigns
-- ------------------------------------------------------------
create table if not exists public.sdc_campaign_settings (
  account_id uuid primary key references public.accounts(id) on delete cascade,
  paused boolean not null default false,
  paused_at timestamptz,
  paused_by uuid,
  segment_tag_ids uuid[] not null default '{}' check (cardinality(segment_tag_ids) <= 50
    and array_position(segment_tag_ids, null) is null),
  frequency_days integer not null default 7 check (frequency_days between 1 and 30),
  dispatch_owner text check (dispatch_owner is null or char_length(dispatch_owner) <= 80),
  dispatch_until timestamptz,
  dispatch_fence integer not null default 0 check (dispatch_fence >= 0),
  updated_by uuid,
  updated_at timestamptz not null default now()
);

create table if not exists public.sdc_campaigns (
  id uuid primary key default gen_random_uuid(),
  account_id uuid not null references public.accounts(id) on delete cascade,
  name text not null check (char_length(btrim(name)) between 1 and 120),
  status text not null default 'draft' check (status in
    ('draft', 'approved', 'scheduled', 'running', 'paused', 'completed', 'cancelled')),
  revision integer not null default 1 check (revision between 1 and 100000),
  -- Meta template names: 1-512 of a-z, 0-9 and _. PostgreSQL regexes allow at most 255 repetitions, so the
  -- length is a separate bound.
  template_name text not null constraint sdc_campaigns_template_name
    check (template_name ~ '^[a-z0-9_]+$' and char_length(template_name) <= 512),
  template_language text not null check (template_language ~ '^[a-z]{2,3}(_[A-Z]{2})?$'),
  template_content_hash text check (template_content_hash is null or template_content_hash ~ '^[a-f0-9]{64}$'),
  variables jsonb not null default '[]'::jsonb check (jsonb_typeof(variables) = 'array' and jsonb_array_length(variables) <= 10),
  audience jsonb not null default '{"type":"all"}'::jsonb check (jsonb_typeof(audience) = 'object'),
  spend_limit_micros bigint check (spend_limit_micros is null or spend_limit_micros between 1 and 100000000000),
  scheduled_at timestamptz,
  -- Approval binding: all set together by the approval, cleared by any edit.
  execution text check (execution is null or execution in ('simulation', 'live')),
  approved_revision integer,
  approval_hash text,
  audience_hash text,
  approved_by uuid,
  approved_at timestamptz,
  eligible_count integer,
  exclusions jsonb,
  unit_micros bigint,
  max_spend_micros bigint,
  rate_card_ref text check (rate_card_ref is null or char_length(rate_card_ref) <= 300),
  sender_phone_number_id text check (sender_phone_number_id is null or sender_phone_number_id ~ '^[1-9][0-9]{0,39}$'),
  -- Execution.
  started_at timestamptz,
  paused_at timestamptz,
  pause_reason text check (pause_reason is null or pause_reason ~ '^[a-z_]{1,60}$'),
  completed_at timestamptz,
  cancelled_at timestamptz,
  end_reason text check (end_reason is null or end_reason ~ '^[a-z_]{1,60}$'),
  created_by uuid,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint sdc_campaigns_approval check (
    (approved_at is null and approval_hash is null and audience_hash is null and approved_by is null and execution is null
      and approved_revision is null and eligible_count is null and unit_micros is null and max_spend_micros is null)
    or (approved_at is not null and approval_hash ~ '^[a-f0-9]{64}$' and audience_hash ~ '^[a-f0-9]{64}$'
      and approved_by is not null and execution is not null and approved_revision = revision
      and template_content_hash is not null and eligible_count between 1 and 1000 and unit_micros >= 0
      and max_spend_micros = eligible_count::bigint * unit_micros
      and (spend_limit_micros is null or max_spend_micros <= spend_limit_micros))),
  constraint sdc_campaigns_status check (status = 'draft' or approved_at is not null),
  constraint sdc_campaigns_live check (execution is distinct from 'live' or
    (unit_micros > 0 and sender_phone_number_id is not null and rate_card_ref is not null)),
  constraint sdc_campaigns_schedule check (status <> 'scheduled' or scheduled_at is not null)
);
-- A database created from an earlier draft of this file has the unusable `{1,512}` check (every insert fails
-- with "invalid repetition count"): replace it with the bound above on every run.
alter table public.sdc_campaigns
  drop constraint if exists sdc_campaigns_template_name_check,
  drop constraint if exists sdc_campaigns_template_name,
  add constraint sdc_campaigns_template_name check (template_name ~ '^[a-z0-9_]+$' and char_length(template_name) <= 512);
create index if not exists sdc_campaigns_due on public.sdc_campaigns (status, scheduled_at)
  where status in ('scheduled', 'running');
create index if not exists sdc_campaigns_account on public.sdc_campaigns (account_id, created_at desc);

create table if not exists public.sdc_campaign_recipients (
  id uuid primary key,
  campaign_id uuid not null references public.sdc_campaigns(id) on delete cascade,
  account_id uuid not null references public.accounts(id) on delete cascade,
  revision integer not null check (revision between 1 and 100000),
  contact_id uuid references public.contacts(id) on delete set null,
  -- sha256 of the approved phone digits: the frequency cap and duplicate checks also hold across contacts
  -- that share a number, without a second copy of the number.
  phone_hash text not null check (phone_hash ~ '^[a-f0-9]{64}$'),
  state text not null default 'queued' check (state in
    ('queued', 'sending', 'submitted', 'delivered', 'read', 'failed', 'skipped', 'unknown', 'cancelled')),
  reason text check (reason is null or reason ~ '^[a-z_]{1,60}$'),
  request_key text not null unique,
  fence integer not null default 0 check (fence >= 0),
  lease_owner text check (lease_owner is null or char_length(lease_owner) <= 80),
  lease_expires_at timestamptz,
  message_id uuid,
  whatsapp_message_id text check (whatsapp_message_id is null or char_length(whatsapp_message_id) <= 200),
  claimed_at timestamptz,
  submitted_at timestamptz,
  delivered_at timestamptz,
  read_at timestamptz,
  finished_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  -- The key names the campaign and the recipient row, so it can reserve one send only.
  constraint sdc_campaign_recipients_key check (request_key = 'sdcm:' || campaign_id::text || ':' || id::text),
  constraint sdc_campaign_recipients_contact unique (campaign_id, revision, contact_id)
);
create index if not exists sdc_campaign_recipients_work
  on public.sdc_campaign_recipients (campaign_id, revision, state);
create index if not exists sdc_campaign_recipients_frequency
  on public.sdc_campaign_recipients (account_id, contact_id, claimed_at) where claimed_at is not null;
create index if not exists sdc_campaign_recipients_frequency_phone
  on public.sdc_campaign_recipients (account_id, phone_hash, claimed_at) where claimed_at is not null;
create index if not exists sdc_campaign_recipients_wamid
  on public.sdc_campaign_recipients (account_id, whatsapp_message_id) where whatsapp_message_id is not null;

-- ------------------------------------------------------------
-- 3. Sender budget: marketing ceilings, feature and campaign holds
-- ------------------------------------------------------------
alter table public.sdc_sender_budget_approvals
  add column if not exists marketing_ceiling_micros bigint,
  add column if not exists marketing_campaign_micros bigint;
alter table public.sdc_sender_budget_attempts
  add column if not exists campaign_id uuid references public.sdc_campaigns(id);
create index if not exists sdc_sender_budget_campaign
  on public.sdc_sender_budget_attempts (campaign_id) where campaign_id is not null;

-- Replace the feature checks of sdc_007/sdc_009 (and this file's own, on a re-run) with the extended list.
do $$
declare c record;
begin
  for c in select conname, conrelid::regclass::text as rel from pg_constraint
    where contype = 'c' and conrelid in ('public.sdc_sender_budget_approvals'::regclass, 'public.sdc_sender_budget_attempts'::regclass)
      and pg_get_constraintdef(oid) ~ 'manual_media'
  loop
    execute format('alter table %s drop constraint %I', c.rel, c.conname);
  end loop;
end $$;

alter table public.sdc_sender_budget_approvals
  add constraint sdc_sender_budget_features check (
    features <@ array['manual_text','manual_media','utility_template','welcome','reminder',
                      'automation','automation_template','meta_flow','marketing_template']::text[]
    and array_position(features, null) is null),
  drop constraint if exists sdc_sender_budget_marketing_ceiling,
  add constraint sdc_sender_budget_marketing_ceiling check (
    marketing_ceiling_micros is null or marketing_ceiling_micros between 1 and daily_micros),
  drop constraint if exists sdc_sender_budget_marketing_campaign,
  add constraint sdc_sender_budget_marketing_campaign check (
    marketing_campaign_micros is null or (marketing_ceiling_micros is not null
      and marketing_campaign_micros between marketing_ceiling_micros and monthly_micros));

alter table public.sdc_sender_budget_attempts
  add constraint sdc_sender_budget_attempt_feature check (
    feature in ('manual_text','manual_media','utility_template','welcome','reminder',
                'automation','automation_template','meta_flow','marketing_template')),
  drop constraint if exists sdc_sender_budget_attempt_campaign,
  add constraint sdc_sender_budget_attempt_campaign check ((feature = 'marketing_template') = (campaign_id is not null));

create table if not exists public.sdc_campaign_budget_holds (
  campaign_id uuid primary key references public.sdc_campaigns(id),
  phone_number_id text not null references public.sdc_sender_budget_approvals(phone_number_id),
  account_id uuid not null,
  held_micros bigint not null check (held_micros between 1 and 100000000000),
  unit_micros bigint not null check (unit_micros >= 1 and unit_micros <= held_micros),
  approval_ref text not null,
  approved_by text not null,
  rate_card_ref text not null,
  created_at timestamptz not null default now(),
  released_at timestamptz,
  release_reason text check (release_reason is null or release_reason in ('completed', 'cancelled', 'operator')),
  constraint sdc_campaign_budget_holds_release check ((released_at is null) = (release_reason is null))
);
create index if not exists sdc_campaign_budget_holds_active
  on public.sdc_campaign_budget_holds (phone_number_id) where released_at is null;

-- The usage view changes shape (marketing columns), so it is recreated with its grant. Attempts count exactly
-- as in sdc_007. Every active hold also counts its unconsumed part (held minus the reserved amount of its
-- unreleased attempts) in every period, like an unresolved attempt.
drop function if exists public.sdc_sender_budget_usage(text, uuid);
create function public.sdc_sender_budget_usage(p_phone text, p_account uuid)
returns table (daily_used bigint, monthly_used bigint, unresolved bigint, attempts bigint,
               daily_limit bigint, monthly_limit bigint, enabled boolean, expires_at timestamptz, features text[],
               service_ceiling bigint, waba_id text, template_ceiling bigint,
               marketing_ceiling bigint, campaign_limit bigint, campaign_held bigint)
language sql stable security definer set search_path = ''
as $$
  select coalesce(sum(coalesce(a.settled_micros, a.reserved_micros)) filter (where coalesce(a.delivered_at, a.settled_at) is null or
           coalesce(a.delivered_at, a.settled_at) >= date_trunc('day', now() at time zone 'Asia/Kolkata') at time zone 'Asia/Kolkata'),0)::bigint
           + max(o.outstanding),
         coalesce(sum(coalesce(a.settled_micros, a.reserved_micros)),0)::bigint + max(o.outstanding),
         count(a.id) filter (where a.delivered_at is null and a.settled_at is null), count(a.id),
         p.daily_micros, p.monthly_micros, p.enabled, p.expires_at, p.features, p.service_ceiling_micros, p.waba_id,
         p.template_ceiling_micros, p.marketing_ceiling_micros, p.marketing_campaign_micros, max(o.outstanding)
  from public.sdc_sender_budget_approvals p
  cross join lateral (
    select coalesce(sum(greatest(h.held_micros - coalesce((
             select sum(x.reserved_micros) from public.sdc_sender_budget_attempts x
              where x.campaign_id = h.campaign_id and x.phone_number_id = h.phone_number_id and x.released_at is null), 0), 0)), 0)::bigint
           as outstanding
      from public.sdc_campaign_budget_holds h
     where h.phone_number_id = p.phone_number_id and h.released_at is null
  ) o
  left join public.sdc_sender_budget_attempts a on a.phone_number_id = p.phone_number_id and a.released_at is null
    and (coalesce(a.delivered_at, a.settled_at) is null or
         coalesce(a.delivered_at, a.settled_at) >= date_trunc('month', now() at time zone 'Asia/Kolkata') at time zone 'Asia/Kolkata')
  where p.phone_number_id = p_phone and p.account_id = p_account
  group by p.phone_number_id;
$$;

-- sdc_009 unchanged, except that a marketing submission can never be reserved here: only against a hold.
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
  if p_feature is null or p_feature = 'marketing_template' then return null; end if;
  select * into v_policy from public.sdc_sender_budget_approvals
    where phone_number_id = p_phone for update;
  if not found or not v_policy.enabled or v_policy.expires_at <= clock_timestamp()
     or v_policy.approved_at > clock_timestamp() or v_policy.account_id is distinct from p_account
     or v_policy.waba_id is distinct from p_waba or p_key is null
     or not (p_feature = any(v_policy.features))
  then return null; end if;

  v_ceiling := case when p_feature in ('utility_template','reminder','automation_template') then v_policy.template_ceiling_micros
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
$$;

-- Before a live campaign starts: hold its approved maximum spend, under the same sender lock as every other
-- reservation. Fails closed unless the operator approval, the marketing feature, the unchanged marketing
-- ceiling, the per-campaign maximum and the daily and monthly caps all allow the full amount. Idempotent for
-- the same campaign and amount.
create or replace function public.sdc_reserve_campaign_hold(
  p_phone text, p_waba text, p_account uuid, p_campaign uuid, p_micros bigint, p_unit bigint
) returns boolean language plpgsql security definer set search_path = ''
as $$
declare
  v_policy public.sdc_sender_budget_approvals%rowtype;
  v_campaign public.sdc_campaigns%rowtype;
  v_hold public.sdc_campaign_budget_holds%rowtype;
  v_usage record;
begin
  select * into v_policy from public.sdc_sender_budget_approvals where phone_number_id = p_phone for update;
  if not found or not v_policy.enabled or v_policy.expires_at <= clock_timestamp()
     or v_policy.approved_at > clock_timestamp() or v_policy.account_id is distinct from p_account
     or v_policy.waba_id is distinct from p_waba or not ('marketing_template' = any(v_policy.features))
     or v_policy.marketing_ceiling_micros is null or v_policy.marketing_campaign_micros is null
     or p_unit is distinct from v_policy.marketing_ceiling_micros
     or p_micros is null or p_micros < p_unit or p_micros > v_policy.marketing_campaign_micros
  then return false; end if;

  select * into v_campaign from public.sdc_campaigns where id = p_campaign and account_id = p_account for update;
  if not found or v_campaign.execution is distinct from 'live' or v_campaign.status not in ('approved', 'scheduled', 'paused')
     or v_campaign.max_spend_micros is distinct from p_micros or v_campaign.unit_micros is distinct from p_unit
     or v_campaign.sender_phone_number_id is distinct from p_phone
  then return false; end if;

  select * into v_hold from public.sdc_campaign_budget_holds where campaign_id = p_campaign;
  if found then
    return v_hold.released_at is null and v_hold.phone_number_id = p_phone and v_hold.account_id = p_account
      and v_hold.held_micros = p_micros and v_hold.unit_micros = p_unit;
  end if;

  select * into v_usage from public.sdc_sender_budget_usage(p_phone, p_account);
  if not found or v_usage.daily_used + p_micros > v_policy.daily_micros
     or v_usage.monthly_used + p_micros > v_policy.monthly_micros
  then return false; end if;

  insert into public.sdc_campaign_budget_holds (campaign_id, phone_number_id, account_id, held_micros, unit_micros,
      approval_ref, approved_by, rate_card_ref)
    values (p_campaign, p_phone, p_account, p_micros, p_unit, v_policy.approval_ref, v_policy.approved_by, v_policy.rate_card_ref);
  return true;
end;
$$;

-- One marketing submission of a running campaign, at its chokepoint: converts one unit of the campaign's hold
-- into an attempt. Refused when the sender approval lapsed, the marketing ceiling changed, the campaign is not
-- running, the key is not this campaign's recipient being sent, or the hold is used up. A key reserves once.
create or replace function public.sdc_reserve_campaign_send(
  p_phone text, p_waba text, p_account uuid, p_key text, p_campaign uuid
) returns uuid language plpgsql security definer set search_path = ''
as $$
declare
  v_policy public.sdc_sender_budget_approvals%rowtype;
  v_hold public.sdc_campaign_budget_holds%rowtype;
  v_used bigint;
  v_id uuid;
begin
  select * into v_policy from public.sdc_sender_budget_approvals where phone_number_id = p_phone for update;
  if not found or not v_policy.enabled or v_policy.expires_at <= clock_timestamp()
     or v_policy.approved_at > clock_timestamp() or v_policy.account_id is distinct from p_account
     or v_policy.waba_id is distinct from p_waba or p_key is null or not ('marketing_template' = any(v_policy.features))
     or v_policy.marketing_ceiling_micros is null
  then return null; end if;

  select * into v_hold from public.sdc_campaign_budget_holds
    where campaign_id = p_campaign and phone_number_id = p_phone and account_id = p_account and released_at is null
    for update;
  if not found or v_hold.unit_micros is distinct from v_policy.marketing_ceiling_micros then return null; end if;

  perform 1 from public.sdc_campaigns c
    join public.sdc_campaign_recipients r on r.campaign_id = c.id and r.revision = c.approved_revision
   where c.id = p_campaign and c.account_id = p_account and c.status = 'running' and c.execution = 'live'
     and r.request_key = p_key and r.state = 'sending' and r.account_id = p_account;
  if not found then return null; end if;

  select coalesce(sum(reserved_micros), 0) into v_used from public.sdc_sender_budget_attempts
    where campaign_id = p_campaign and phone_number_id = p_phone and released_at is null;
  if v_used + v_hold.unit_micros > v_hold.held_micros then return null; end if;

  insert into public.sdc_sender_budget_attempts (phone_number_id, account_id, request_key, feature,
      approval_ref, approved_by, rate_card_ref, reserved_micros, campaign_id)
    values (p_phone, p_account, p_key, 'marketing_template', v_policy.approval_ref,
      v_policy.approved_by, v_policy.rate_card_ref, v_hold.unit_micros, p_campaign)
    on conflict (phone_number_id, request_key) do nothing returning id into v_id;
  return v_id;
end;
$$;

-- Completion or cancellation returns the unconsumed part of the hold. Attempts keep their own holds
-- (unknown outcomes included) until delivery reconciliation or operator settlement.
create or replace function public.sdc_release_campaign_hold(p_campaign uuid, p_account uuid, p_reason text)
returns boolean language plpgsql security definer set search_path = ''
as $$
declare v_phone text;
begin
  if p_reason is null or p_reason not in ('completed', 'cancelled', 'operator') then return false; end if;
  select phone_number_id into v_phone from public.sdc_campaign_budget_holds
    where campaign_id = p_campaign and account_id = p_account;
  if not found then return false; end if;
  perform 1 from public.sdc_sender_budget_approvals where phone_number_id = v_phone for update;
  update public.sdc_campaign_budget_holds set released_at = clock_timestamp(), release_reason = p_reason
    where campaign_id = p_campaign and account_id = p_account and released_at is null;
  return found;
end;
$$;

-- ------------------------------------------------------------
-- 4. Privileges
-- ------------------------------------------------------------
do $$
declare t text;
begin
  foreach t in array array['sdc_marketing_consent', 'sdc_marketing_consent_events', 'sdc_campaign_settings',
    'sdc_campaigns', 'sdc_campaign_recipients', 'sdc_campaign_budget_holds']
  loop
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on table public.%I from public, anon, authenticated, service_role', t);
  end loop;
end $$;
grant select on public.sdc_marketing_consent, public.sdc_marketing_consent_events, public.sdc_campaign_budget_holds to service_role;
grant select, insert, update, delete on public.sdc_campaign_settings, public.sdc_campaigns, public.sdc_campaign_recipients to service_role;

revoke all on function public.sdc_set_marketing_consent(uuid, uuid, text, text, timestamptz, text, text, text, text) from public, anon, authenticated;
revoke all on function public.sdc_marketing_consent_follow_stop() from public, anon, authenticated, service_role;
revoke all on function public.sdc_sender_budget_usage(text, uuid) from public, anon, authenticated;
revoke all on function public.sdc_reserve_sender_budget(text, text, uuid, text, text) from public, anon, authenticated;
revoke all on function public.sdc_reserve_campaign_hold(text, text, uuid, uuid, bigint, bigint) from public, anon, authenticated;
revoke all on function public.sdc_reserve_campaign_send(text, text, uuid, text, uuid) from public, anon, authenticated;
revoke all on function public.sdc_release_campaign_hold(uuid, uuid, text) from public, anon, authenticated;
grant execute on function public.sdc_set_marketing_consent(uuid, uuid, text, text, timestamptz, text, text, text, text) to service_role;
grant execute on function public.sdc_sender_budget_usage(text, uuid) to service_role;
grant execute on function public.sdc_reserve_sender_budget(text, text, uuid, text, text) to service_role;
grant execute on function public.sdc_reserve_campaign_hold(text, text, uuid, uuid, bigint, bigint) to service_role;
grant execute on function public.sdc_reserve_campaign_send(text, text, uuid, text, uuid) to service_role;
grant execute on function public.sdc_release_campaign_hold(uuid, uuid, text) to service_role;
commit;
