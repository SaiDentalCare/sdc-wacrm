-- ============================================================
-- KareOps Connect (SDC Phases 9E and 9F) — durable workflow runtime and Meta-native Flow sessions.
--
-- Additive and idempotent. Apply after sdc_003 (send reservations), on the development project only, after a
-- backup and approval. Not part of the production order. Nothing here changes an upstream table.
--
-- 9E workflows (published versions of existing automations):
--   sdc_workflow_versions  immutable compiled snapshot per publish; one `published` row per automation.
--                          A run keeps executing the version it started on; `retired` cancels its runs.
--   sdc_workflow_controls  per-account emergency pause.
--   sdc_workflow_events    idempotent event intake: one row per (account, event_key).
--   sdc_workflow_runs      durable execution state. One run per (automation, event); at most one active run
--                          per (automation, contact). Claims are compare-and-set on `fence`; a worker whose
--                          lease expired can no longer write (every write is conditioned on its fence).
--                          `unknown` = a send outcome is ambiguous: never resubmitted automatically.
-- 9F Meta-native Flows:
--   sdc_meta_flow_definitions  local, versioned binding of a supported flow kind to a Meta Flow id, with the
--                              last read-only Meta metadata sync. One `published` row per (account, kind).
--   sdc_meta_flow_sessions     one row per Flow message sent; the flow token is stored only as a hash.
--   sdc_meta_flow_responses    response history: actions, screens, outcome codes and request digests.
--                              No field values are stored.
--
-- Access: service role only (every route scopes by the authenticated account).
-- ============================================================
begin;

create table if not exists public.sdc_workflow_versions (
  id uuid primary key default gen_random_uuid(),
  account_id uuid not null references public.accounts(id) on delete cascade,
  automation_id uuid not null references public.automations(id) on delete cascade,
  version integer not null check (version between 1 and 100000),
  definition jsonb not null,
  content_hash text not null check (content_hash ~ '^[a-f0-9]{64}$'),
  status text not null check (status in ('published', 'superseded', 'retired')),
  published_by uuid,
  published_at timestamptz not null default now(),
  retired_at timestamptz,
  constraint sdc_workflow_versions_number unique (automation_id, version)
);
create unique index if not exists sdc_workflow_versions_current
  on public.sdc_workflow_versions (automation_id) where status = 'published';
create index if not exists sdc_workflow_versions_account
  on public.sdc_workflow_versions (account_id, status);

create table if not exists public.sdc_workflow_controls (
  account_id uuid primary key references public.accounts(id) on delete cascade,
  paused boolean not null default false,
  paused_at timestamptz,
  paused_by uuid,
  reason text check (reason is null or char_length(reason) <= 200),
  updated_at timestamptz not null default now()
);

create table if not exists public.sdc_workflow_events (
  id uuid primary key default gen_random_uuid(),
  account_id uuid not null references public.accounts(id) on delete cascade,
  event_key text not null check (char_length(event_key) between 8 and 200),
  source text not null check (source in ('inbound', 'dental', 'tag')),
  trigger_type text not null check (trigger_type in
    ('new_message_received', 'keyword_match', 'first_inbound_message', 'tag_added', 'dental_event')),
  contact_id uuid references public.contacts(id) on delete cascade,
  conversation_id uuid references public.conversations(id) on delete set null,
  depth integer not null default 0 check (depth between 0 and 3),
  facts jsonb not null default '{}'::jsonb,
  occurred_at timestamptz not null,
  created_at timestamptz not null default now(),
  constraint sdc_workflow_events_key unique (account_id, event_key, trigger_type)
);
create index if not exists sdc_workflow_events_created on public.sdc_workflow_events (created_at);

create table if not exists public.sdc_workflow_runs (
  id uuid primary key default gen_random_uuid(),
  account_id uuid not null references public.accounts(id) on delete cascade,
  automation_id uuid not null references public.automations(id) on delete cascade,
  version_id uuid not null references public.sdc_workflow_versions(id) on delete cascade,
  event_id uuid not null references public.sdc_workflow_events(id) on delete cascade,
  contact_id uuid references public.contacts(id) on delete cascade,
  conversation_id uuid references public.conversations(id) on delete set null,
  status text not null check (status in
    ('queued', 'running', 'waiting', 'completed', 'failed', 'cancelled', 'skipped', 'unknown')),
  cursor text check (cursor is null or char_length(cursor) <= 80),
  run_at timestamptz not null default now(),
  lease_owner text,
  lease_expires_at timestamptz,
  fence integer not null default 0,
  steps_executed integer not null default 0 check (steps_executed between 0 and 200),
  messages_sent integer not null default 0 check (messages_sent between 0 and 20),
  history jsonb not null default '[]'::jsonb,
  end_reason text check (end_reason is null or char_length(end_reason) <= 80),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  ended_at timestamptz,
  constraint sdc_workflow_runs_event unique (automation_id, event_id)
);
create unique index if not exists sdc_workflow_runs_one_active
  on public.sdc_workflow_runs (automation_id, contact_id) where status in ('queued', 'running', 'waiting');
create index if not exists sdc_workflow_runs_due
  on public.sdc_workflow_runs (status, run_at) where status in ('queued', 'running', 'waiting');
create index if not exists sdc_workflow_runs_history
  on public.sdc_workflow_runs (account_id, automation_id, created_at desc);

create table if not exists public.sdc_meta_flow_definitions (
  id uuid primary key default gen_random_uuid(),
  account_id uuid not null references public.accounts(id) on delete cascade,
  flow_kind text not null check (flow_kind in ('appointment_request')),
  version integer not null check (version between 1 and 100000),
  meta_flow_id text not null check (meta_flow_id ~ '^[1-9][0-9]{0,39}$'),
  status text not null check (status in ('draft', 'published', 'retired')),
  cta text not null check (char_length(cta) between 1 and 30),
  body_text text not null check (char_length(body_text) between 1 and 1024),
  meta_status text check (meta_status is null or meta_status in
    ('DRAFT', 'PUBLISHED', 'DEPRECATED', 'BLOCKED', 'THROTTLED')),
  meta_validation_errors integer,
  meta_json_version text,
  meta_endpoint_uri text,
  meta_synced_at timestamptz,
  created_by uuid,
  created_at timestamptz not null default now(),
  published_at timestamptz,
  retired_at timestamptz,
  constraint sdc_meta_flow_definitions_number unique (account_id, flow_kind, version)
);
create unique index if not exists sdc_meta_flow_definitions_current
  on public.sdc_meta_flow_definitions (account_id, flow_kind) where status = 'published';

create table if not exists public.sdc_meta_flow_sessions (
  id uuid primary key default gen_random_uuid(),
  account_id uuid not null references public.accounts(id) on delete cascade,
  definition_id uuid not null references public.sdc_meta_flow_definitions(id) on delete cascade,
  contact_id uuid not null references public.contacts(id) on delete cascade,
  conversation_id uuid references public.conversations(id) on delete set null,
  token_hash text not null unique check (token_hash ~ '^[a-f0-9]{64}$'),
  status text not null check (status in
    ('issued', 'active', 'submitted', 'completed', 'expired', 'cancelled', 'failed')),
  screen text check (screen is null or screen ~ '^[A-Z][A-Z_]{0,39}$'),
  seq integer not null default 0 check (seq between 0 and 200),
  expires_at timestamptz not null,
  request_key text not null check (char_length(request_key) between 8 and 200),
  submission_ref text check (submission_ref is null or submission_ref ~ '^[a-f0-9]{16,64}$'),
  failure_code text check (failure_code is null or char_length(failure_code) <= 60),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  submitted_at timestamptz,
  completed_at timestamptz
);
create index if not exists sdc_meta_flow_sessions_contact
  on public.sdc_meta_flow_sessions (account_id, contact_id, created_at desc);

create table if not exists public.sdc_meta_flow_responses (
  id uuid primary key default gen_random_uuid(),
  account_id uuid not null references public.accounts(id) on delete cascade,
  session_id uuid not null references public.sdc_meta_flow_sessions(id) on delete cascade,
  kind text not null check (kind in ('data_exchange', 'nfm_reply', 'error_notification')),
  action text check (action is null or action in ('INIT', 'data_exchange', 'BACK', 'complete')),
  screen text check (screen is null or screen ~ '^[A-Z][A-Z_]{0,39}$'),
  request_digest text not null check (request_digest ~ '^[a-f0-9]{64}$'),
  outcome text not null check (char_length(outcome) <= 40),
  code text check (code is null or char_length(code) <= 60),
  created_at timestamptz not null default now(),
  constraint sdc_meta_flow_responses_replay unique (session_id, kind, request_digest)
);

do $$
declare t text;
begin
  foreach t in array array['sdc_workflow_versions', 'sdc_workflow_controls', 'sdc_workflow_events',
    'sdc_workflow_runs', 'sdc_meta_flow_definitions', 'sdc_meta_flow_sessions', 'sdc_meta_flow_responses']
  loop
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on table public.%I from anon, authenticated', t);
    execute format('grant all on table public.%I to service_role', t);
  end loop;
end $$;
commit;
