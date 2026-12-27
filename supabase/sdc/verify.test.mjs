// KareOps Connect — supabase/sdc/verify.sql on a fresh, disposable PostgreSQL server.
// SHAPE stands in for the hosted Supabase objects verify.sql reads (storage, auth, realtime, member RPCs) and
// reproduces the grants upstream 064/066 and sdc_004 leave: members get CRUD on new public tables by default,
// service_role ALL, and new functions are executable by the API roles until a file revokes it. The real
// files then apply on top, so every verify.sql row is evaluated against the grants each file actually leaves.
// Each defect is injected in a transaction that is rolled back; verify.sql itself always runs read-only.
// Opt in:  SDC_TEST_PG_SOCKET=<private-disposable-socket> node --test supabase/sdc/verify.test.mjs
// or run every SQL test on its own fresh server:  supabase/sdc/run-pg-tests.sh
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { statSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { before, test } from 'node:test'
import { promisify } from 'node:util'

const exec = promisify(execFile)
const socket = process.env.SDC_TEST_PG_SOCKET ?? ''
const port = process.env.SDC_TEST_PG_PORT ?? '54219'
const skip = !socket
const file = (name) => fileURLToPath(new URL(`./${name}`, import.meta.url))
const SEP = '\x1f'

// Test-only stand-ins; never applied anywhere but this disposable server.
const SHAPE = `
create type public.account_role_enum as enum ('owner', 'admin', 'agent', 'viewer');
create function public.is_account_member(p_account uuid, p_min_role public.account_role_enum)
  returns boolean language sql stable as $$ select false $$;
create function public.touch_presence(p_status text) returns void language sql as $$ select $$;
create function public.redeem_invitation(p_token text) returns uuid language sql as $$ select null::uuid $$;
create function public.dashboard_overview(p_days integer, p_tz text) returns jsonb language sql stable as $$ select '{}'::jsonb $$;
create function public.peek_invitation(p_token text) returns jsonb language sql stable as $$ select null::jsonb $$;
create table public.pending_message_statuses (id uuid primary key);
create table public.message_reactions (id uuid primary key);
create table public.flow_runs (id uuid primary key);
create table public.notifications (id uuid primary key, read_at timestamptz);
create table public.member_presence (id uuid primary key);
do $$ declare t text; begin
  for t in select relname from pg_class where relnamespace = 'public'::regnamespace and relkind = 'r' loop
    execute format('alter table public.%I enable row level security', t);
  end loop;
end $$;
grant usage on schema public to anon, authenticated, service_role;
grant select, insert, update, delete on all tables in schema public to authenticated;
grant all on all tables in schema public to service_role;
grant usage, select on all sequences in schema public to authenticated, service_role;
revoke update on public.notifications from authenticated;
grant update (read_at) on public.notifications to authenticated;
revoke all on table public.pending_message_statuses from anon, authenticated;
revoke update on public.messages from authenticated;
alter default privileges in schema public grant select, insert, update, delete on tables to authenticated;
alter default privileges in schema public grant all on tables to service_role;
alter default privileges in schema public grant usage, select on sequences to authenticated, service_role;
alter default privileges in schema public grant execute on functions to authenticated, service_role;
revoke execute on all functions in schema public from public, anon;
grant execute on all functions in schema public to authenticated, service_role;
grant execute on function public.peek_invitation(text) to anon;
create schema storage;
create table storage.buckets (id text primary key, public boolean not null default false);
insert into storage.buckets values ('avatars', false), ('flow-media', false), ('chat-media', false);
create schema auth;
create table auth.users (id uuid primary key);
create function auth.on_user_created_stub() returns trigger language plpgsql as $$ begin return new; end $$;
create trigger on_auth_user_created after insert on auth.users for each row execute function auth.on_user_created_stub();
set client_min_messages = error;
create publication supabase_realtime for table public.messages, public.conversations, public.message_reactions,
  public.flow_runs, public.notifications, public.member_presence;
`

const PROTECTED = 'protected SDC tables: service_role exactly as intended, no other API grant (no direct writes)'
const PROTECTED_RLS = 'protected SDC tables: RLS on, no policy'
const OTHER_SDC = 'other SDC tables: no anon, authenticated or PUBLIC grant beyond member reads'
const ORDINARY = 'service_role has CRUD on every public table except the protected SDC tables'
const NO_MEMBER_FN = 'no sdc_ function is executable by anon, authenticated or PUBLIC'
const GUARDED = 'guarded SDC budget, consent and campaign functions: service_role only'
const OPERATOR = 'operator-only SDC functions (settlement, consent trigger): no API role can execute'
const COMPLETE = 'budget, consent and campaign files complete (sdc_006, sdc_007, sdc_010, sdc_011: all objects or none)'
const ANON_TABLES = 'anon has no privilege on any public table'
const ANON_FN = 'anon can execute only peek_invitation'
const RLS_ALL = 'RLS enabled on every public table'
const MEMBERS_001 = 'SDC tables: members read-only, reservations hidden, service_role full'
const NEW_ROWS = [ORDINARY, PROTECTED, PROTECTED_RLS, OTHER_SDC, NO_MEMBER_FN, GUARDED, OPERATOR, COMPLETE]
const INFO_FILES = 'info: budget, consent and campaign files present = '

async function psql(...args) {
  const { stdout } = await exec('psql', ['-XAtq', '-F', SEP, '-h', socket, '-p', port, '-d', 'postgres', '-v', 'ON_ERROR_STOP=1', ...args], {
    env: { PATH: process.env.PATH },
  })
  return stdout.split('\n').filter(Boolean).join('\n')
}
const sql = (statement) => psql('-c', statement)
const apply = (...names) => names.reduce((done, name) => done.then(() => psql('-f', file(name))), Promise.resolve())

// Runs verify.sql read-only, after an optional defect in the same transaction, which is then rolled back.
async function verify(defect) {
  const steps = defect ? ['-c', 'begin', '-c', defect, '-c', 'set transaction read only'] : ['-c', 'begin read only']
  const rows = (await psql(...steps, '-f', file('verify.sql'), '-c', 'rollback')).split('\n').map((line) => line.split(SEP))
  for (const row of rows) assert.equal(row.length, 3, `verify.sql row shape: ${row.join(' | ')}`)
  const failed = rows.filter(([, ok]) => ok !== 't').map(([item, , detail]) => ({ item, detail }))
  const info = rows.find(([item]) => item.startsWith(INFO_FILES))?.[0].slice(INFO_FILES.length)
  return { items: rows.map(([item]) => item), failed, info }
}
// The defect fails exactly these rows (no more, no fewer); each detail names what is wrong.
async function detects(defect, expected) {
  const { failed } = await verify(defect)
  assert.deepEqual(failed.map((f) => f.item).sort(), Object.keys(expected).sort(), `rows failed by: ${defect}`)
  for (const { item, detail } of failed) {
    for (const part of [expected[item]].flat()) assert.ok(detail.includes(part), `${item}: "${detail}" names "${part}"`)
  }
  return failed
}

before(async () => {
  if (skip) return
  assert.match(socket, /^\/(?:private\/)?tmp\/sdc8e-pg\.[A-Za-z0-9]+$/)
  assert.match(port, /^\d{4,5}$/)
  assert.equal(statSync(`${socket}/.s.PGSQL.${port}`).isSocket(), true)
  assert.equal(await sql("select coalesce(to_regclass('public.sdc_send_reservations')::text, 'fresh')"), 'fresh')
  await psql('-f', file('pg-bootstrap.sql'))
  await psql('-c', SHAPE)
  await apply('sdc_001_account_policies.sql', 'sdc_002_contact_consent.sql', 'sdc_003_send_reservations.sql',
    'sdc_005_message_origin.sql')
})

test('the sdc_004 preflight state passes every row and reports no budget, consent or campaign file', { skip }, async () => {
  const { items, failed, info } = await verify()
  assert.deepEqual(failed, [])
  assert.equal(items.length, 32)
  for (const item of NEW_ROWS) assert.ok(items.includes(item), item)
  assert.equal(info, 'none')
})

test('each later file is verified as soon as it is applied; the hosted matrix is the intended one', { skip }, async () => {
  for (const [names, present] of [
    [['sdc_006_sender_budget.sql'], 'sdc_006'],
    [['sdc_007_template_budget.sql', 'sdc_008_workflow_runtime.sql', 'sdc_009_automation_budget.sql'], 'sdc_006, sdc_007'],
    [['sdc_010_ai_budget.sql'], 'sdc_006, sdc_007, sdc_010'],
    [['sdc_011_marketing_campaigns.sql'], 'sdc_006, sdc_007, sdc_010, sdc_011'],
  ]) {
    await apply(...names)
    const { failed, info } = await verify()
    assert.deepEqual(failed, [], `after ${names.join(', ')}`)
    assert.equal(info, present)
  }
  // The grants the files leave are the ones reported on the hosted development project.
  assert.equal(await sql(`select string_agg(c.relname || '=' || array_to_string(array(
        select k from unnest(array['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER']) k
         where has_table_privilege('service_role', c.oid, k)), '+'), ' ' order by c.relname)
      from pg_class c where c.relnamespace = 'public'::regnamespace and c.relkind = 'r' and c.relname like 'sdc\\_%'
       and not (has_table_privilege('service_role', c.oid, 'SELECT') and has_table_privilege('service_role', c.oid, 'INSERT')
            and has_table_privilege('service_role', c.oid, 'UPDATE') and has_table_privilege('service_role', c.oid, 'DELETE'))`),
  ['sdc_ai_assist_settings=SELECT+INSERT+UPDATE', 'sdc_ai_budget_approvals=SELECT', 'sdc_ai_budget_attempts=SELECT',
    'sdc_campaign_budget_holds=SELECT', 'sdc_marketing_consent=SELECT', 'sdc_marketing_consent_events=SELECT',
    'sdc_sender_budget_approvals=SELECT', 'sdc_sender_budget_attempts=SELECT'].join(' '))
})

test('a direct write, delete or missing read on a protected table fails the exact-grant row', { skip }, async () => {
  await detects('grant insert on public.sdc_sender_budget_attempts to service_role',
    { [PROTECTED]: 'sdc_sender_budget_attempts: service_role has INSERT' })
  // A single-column grant is still a direct write.
  await detects('grant update (charged_micros) on public.sdc_ai_budget_attempts to service_role',
    { [PROTECTED]: 'sdc_ai_budget_attempts: service_role has UPDATE' })
  await detects('grant delete on public.sdc_ai_assist_settings to service_role',
    { [PROTECTED]: 'sdc_ai_assist_settings: service_role has DELETE' })
  await detects('grant truncate on public.sdc_marketing_consent_events to service_role',
    { [PROTECTED]: 'sdc_marketing_consent_events: service_role has TRUNCATE' })
  await detects('revoke update on public.sdc_ai_assist_settings from service_role',
    { [PROTECTED]: 'sdc_ai_assist_settings: service_role lacks UPDATE' })
  await detects('revoke select on public.sdc_campaign_budget_holds from service_role',
    { [PROTECTED]: 'sdc_campaign_budget_holds: service_role lacks SELECT' })
  await detects('grant select on public.sdc_marketing_consent to authenticated',
    { [PROTECTED]: 'sdc_marketing_consent: authenticated has SELECT' })
  await detects('grant insert on public.sdc_sender_budget_approvals to anon',
    { [ANON_TABLES]: 'sdc_sender_budget_approvals', [PROTECTED]: 'sdc_sender_budget_approvals: anon has INSERT' })
  // A column grant to PUBLIC reaches every role; the table-level anon row cannot see it, the exact matrix does.
  await detects('grant references (account_id) on public.sdc_campaign_budget_holds to public',
    { [PROTECTED]: ['anon has REFERENCES', 'authenticated has REFERENCES', 'public has REFERENCES', 'service_role has REFERENCES'] })
  await detects('create policy sdc_test_read on public.sdc_ai_budget_approvals for select to authenticated using (true)',
    { [PROTECTED_RLS]: 'sdc_ai_budget_approvals' })
  await detects('alter table public.sdc_marketing_consent disable row level security',
    { [RLS_ALL]: 'sdc_marketing_consent', [PROTECTED_RLS]: 'sdc_marketing_consent' })
})

test('ordinary tables keep service_role CRUD and the other SDC tables stay closed to members', { skip }, async () => {
  await detects('revoke delete on public.sdc_campaigns from service_role', { [ORDINARY]: 'sdc_campaigns' })
  await detects('revoke insert on public.contacts from service_role', { [ORDINARY]: 'contacts' })
  await detects('grant insert on public.sdc_workflow_runs to authenticated',
    { [OTHER_SDC]: 'sdc_workflow_runs: authenticated has INSERT' })
  await detects('grant update on public.sdc_contact_consent to authenticated',
    { [MEMBERS_001]: '', [OTHER_SDC]: 'sdc_contact_consent: authenticated has UPDATE' })
  await detects('revoke select on public.sdc_contact_consent_events from authenticated',
    { [OTHER_SDC]: 'sdc_contact_consent_events: authenticated lacks SELECT' })
})

test('guarded functions stay service_role only and settlement stays operator-only', { skip }, async () => {
  await detects('grant execute on function public.sdc_settle_sender_attempt(uuid, bigint, text) to service_role',
    { [OPERATOR]: 'sdc_settle_sender_attempt' })
  await detects('grant execute on function public.sdc_settle_ai_attempt(uuid, bigint, bigint, text) to authenticated',
    { [NO_MEMBER_FN]: 'sdc_settle_ai_attempt', [OPERATOR]: 'sdc_settle_ai_attempt' })
  await detects('grant execute on function public.sdc_marketing_consent_follow_stop() to service_role',
    { [OPERATOR]: 'sdc_marketing_consent_follow_stop' })
  await detects('revoke execute on function public.sdc_reserve_campaign_send(text, text, uuid, text, uuid) from service_role',
    { [GUARDED]: 'sdc_reserve_campaign_send' })
  await detects('grant execute on function public.sdc_reserve_ai_budget(uuid, text, text, text, text, text, integer, uuid, uuid) to public',
    { [ANON_FN]: 'sdc_reserve_ai_budget', [NO_MEMBER_FN]: 'sdc_reserve_ai_budget', [GUARDED]: 'sdc_reserve_ai_budget' })
  // A file that is only partly present fails, and is no longer reported as present.
  await detects('drop function public.sdc_release_campaign_hold(uuid, uuid, text)',
    { [COMPLETE]: 'sdc_011 lacks public.sdc_release_campaign_hold(uuid, uuid, text)' })
  assert.equal((await verify('drop function public.sdc_settle_ai_attempt(uuid, bigint, bigint, text)')).info, 'sdc_006, sdc_007, sdc_011')
  // Nothing above persisted: the database is back to every row passing.
  const { failed, info } = await verify()
  assert.deepEqual(failed, [])
  assert.equal(info, 'sdc_006, sdc_007, sdc_010, sdc_011')
})
