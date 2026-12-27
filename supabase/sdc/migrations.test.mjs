// Every accumulated SDC migration (sdc_001–sdc_011 except the catalogue hardening sdc_004, which needs the real
// Supabase schema), in order and twice, on a fresh disposable PostgreSQL server with the stub bootstrap.
// Opt in:  SDC_TEST_PG_SOCKET=<private-disposable-socket> node --test supabase/sdc/migrations.test.mjs
// or run every SQL test on its own fresh server:  supabase/sdc/run-pg-tests.sh
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { promisify } from 'node:util'

const exec = promisify(execFile)
const socket = process.env.SDC_TEST_PG_SOCKET ?? ''
const port = process.env.SDC_TEST_PG_PORT ?? '54219'
const file = (name) => fileURLToPath(new URL(`./${name}`, import.meta.url))
const ORDER = [
  'sdc_001_account_policies.sql', 'sdc_002_contact_consent.sql', 'sdc_003_send_reservations.sql',
  'sdc_005_message_origin.sql', 'sdc_006_sender_budget.sql', 'sdc_007_template_budget.sql',
  'sdc_008_workflow_runtime.sql', 'sdc_009_automation_budget.sql', 'sdc_010_ai_budget.sql',
  'sdc_011_marketing_campaigns.sql',
]

async function psql(...args) {
  const { stdout } = await exec('psql', ['-XAt', '-h', socket, '-p', port, '-d', 'postgres', '-v', 'ON_ERROR_STOP=1', ...args], {
    env: { PATH: process.env.PATH },
  })
  return stdout.trim()
}
const sql = (statement) => psql('-c', statement)

// Every `.rpc('sdc_…', { p_…: … })` call in the application, so the final SQL contract is checked against the
// code that calls it (named parameters must match exactly; supabase-js calls functions by argument name).
function applicationRpcCalls() {
  const root = fileURLToPath(new URL('../../src', import.meta.url))
  const calls = new Map()
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) walk(path)
      else if (/\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name)) {
        const text = readFileSync(path, 'utf8')
        for (const match of text.matchAll(/\.rpc\(\s*'(sdc_[a-z_]+)'\s*,\s*\{/g)) {
          let depth = 1, end = match.index + match[0].length
          while (depth && end < text.length) { if (text[end] === '{') depth++; else if (text[end] === '}') depth--; end++ }
          const body = text.slice(match.index + match[0].length - 1, end)
          const names = new Set([...body.matchAll(/\b(p_[a-z_]+)\s*:/g), ...body.matchAll(/[{,]\s*(p_[a-z_]+)\s*(?=[,}])/g)].map((m) => m[1]))
          const known = calls.get(match[1]) ?? new Set()
          known.add([...names].sort().join(','))
          calls.set(match[1], known)
        }
      }
    }
  }
  walk(root)
  return calls
}
const fingerprint = () => sql(`select md5(string_agg(def, '|' order by def)) from (
  select pg_get_functiondef(p.oid) as def from pg_proc p join pg_namespace n on n.oid = p.pronamespace
   where n.nspname = 'public' and p.proname like 'sdc\\_%'
  union all
  select conrelid::regclass || ':' || conname || ':' || pg_get_constraintdef(oid) from pg_constraint
   where conrelid in ('public.sdc_sender_budget_approvals'::regclass, 'public.sdc_sender_budget_attempts'::regclass)) d`)

test('sdc_001–sdc_011 apply in order, re-apply cleanly and leave no API role with table access', { skip: !socket }, async () => {
  assert.match(socket, /^\/(?:private\/)?tmp\/sdc8e-pg\.[A-Za-z0-9]+$/)
  assert.match(port, /^\d{4,5}$/)
  assert.equal(statSync(`${socket}/.s.PGSQL.${port}`).isSocket(), true)
  assert.equal(await sql("select coalesce(to_regclass('public.sdc_send_reservations')::text, 'fresh')"), 'fresh')
  await psql('-f', file('pg-bootstrap.sql'))
  for (const round of [1, 2]) {
    for (const name of ORDER) {
      await psql('-f', file(name)).catch((err) => { throw new Error(`${name} failed on run ${round}: ${err.stderr ?? err.message}`) })
    }
  }
  // Each new table is closed to the anonymous and signed-in API roles.
  const tables = ['sdc_sender_budget_approvals', 'sdc_sender_budget_attempts', 'sdc_ai_budget_approvals', 'sdc_ai_budget_attempts',
    'sdc_ai_assist_settings', 'sdc_ai_knowledge_approvals', 'sdc_workflow_runs', 'sdc_marketing_consent', 'sdc_marketing_consent_events',
    'sdc_campaign_settings', 'sdc_campaigns', 'sdc_campaign_recipients', 'sdc_campaign_budget_holds']
  for (const table of tables) {
    for (const role of ['anon', 'authenticated']) {
      assert.equal(await sql(`select has_table_privilege('${role}', 'public.${table}', 'select,insert,update,delete')`), 'f', `${role} on ${table}`)
    }
    assert.equal(await sql(`select relrowsecurity from pg_class where oid = 'public.${table}'::regclass`), 't', `RLS on ${table}`)
  }
  // Operator-only functions stay operator-only.
  for (const fn of ['public.sdc_settle_sender_attempt(uuid, bigint, text)', 'public.sdc_settle_ai_attempt(uuid, bigint, bigint, text)']) {
    assert.equal(await sql(`select has_function_privilege('service_role', '${fn}', 'execute')`), 'f', fn)
  }
  // The final sender-budget function shape is the sdc_011 one.
  assert.match(await sql("select pg_get_function_result('public.sdc_sender_budget_usage(text, uuid)'::regprocedure)"), /campaign_held bigint/)

  // Re-applying an earlier budget file on its own never downgrades a later one: every sdc_ function and every
  // sender-budget constraint is byte-identical afterwards (sdc_007 and sdc_009 would otherwise restore their
  // narrower feature lists, and sdc_009 the generic marketing reservation that sdc_011 refuses).
  const final = await fingerprint()
  for (const name of ['sdc_006_sender_budget.sql', 'sdc_007_template_budget.sql', 'sdc_009_automation_budget.sql']) {
    await psql('-f', file(name))
    assert.equal(await fingerprint(), final, `${name} re-applied alone changed a later definition`)
  }
  assert.match(await sql(`select pg_get_functiondef('public.sdc_reserve_sender_budget(text,text,uuid,text,text)'::regprocedure)`),
    /p_feature = 'marketing_template'/)

  // RPC contract and privileges. No sdc_ function is callable by the anonymous or signed-in API roles.
  assert.equal(await sql(`select count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.proname like 'sdc\\_%'
      and (has_function_privilege('anon', p.oid, 'execute') or has_function_privilege('authenticated', p.oid, 'execute'))`), '0')
  // Every function the application calls exists once, with exactly the named parameters it passes, and the
  // service role may execute it.
  const calls = applicationRpcCalls()
  assert.ok(calls.size >= 14, `found ${calls.size} application RPCs`)
  for (const [name, variants] of calls) {
    const rows = (await sql(`select array_to_string(array(select a from unnest(coalesce(p.proargnames, '{}')) as t(a)
        where a like 'p\\_%' order by 1), ','), has_function_privilege('service_role', p.oid, 'execute')
      from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.proname = '${name}'`)).split('\n')
    assert.equal(rows.length, 1, `${name} has exactly one overload`)
    const [args, executable] = rows[0].split('|')
    for (const used of variants) assert.equal(used, args, `${name}: the application passes (${used}), SQL takes (${args})`)
    assert.equal(executable, 't', `${name} is executable by the service role`)
  }
})
