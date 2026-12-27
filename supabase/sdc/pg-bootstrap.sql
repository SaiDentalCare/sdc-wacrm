-- ============================================================
-- KareOps Connect — disposable PostgreSQL bootstrap for the SDC SQL tests ONLY.
--
-- Creates the three Supabase API roles and minimal stand-ins for the upstream tables and function the
-- sdc_* migrations reference, so they can be applied to a fresh local server. Never run this against a
-- Supabase project: the real schema already has these objects and the stubs are not the real ones.
-- Idempotent. Used by run-pg-tests.sh and by each *.test.mjs file.
-- ============================================================
do $$
begin
  if not exists (select from pg_roles where rolname = 'anon') then create role anon nologin; end if;
  if not exists (select from pg_roles where rolname = 'authenticated') then create role authenticated nologin; end if;
  if not exists (select from pg_roles where rolname = 'service_role') then create role service_role nologin; end if;
end $$;
alter role service_role bypassrls;
grant usage on schema public to anon, authenticated, service_role;

create table if not exists public.accounts (id uuid primary key, owner_user_id uuid);
create table if not exists public.contacts (
  id uuid primary key, account_id uuid not null references public.accounts(id) on delete cascade,
  phone text, name text
);
create table if not exists public.conversations (
  id uuid primary key, account_id uuid not null references public.accounts(id) on delete cascade,
  contact_id uuid references public.contacts(id) on delete cascade
);
create table if not exists public.messages (id uuid primary key, conversation_id uuid references public.conversations(id));
create table if not exists public.automations (id uuid primary key, account_id uuid not null references public.accounts(id));
create table if not exists public.ai_knowledge_documents (
  id uuid primary key, account_id uuid not null, title text not null, content text not null
);
create or replace function public.is_account_member(p_account uuid, p_min_role text default 'viewer')
returns boolean language sql stable as $$ select false $$;
