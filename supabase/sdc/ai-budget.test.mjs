// SDC Phase 9G (sdc_010). Opt in against a fresh, disposable PostgreSQL server on a private Unix socket:
//   SDC_TEST_PG_SOCKET=<private-disposable-socket> node --test supabase/sdc/ai-budget.test.mjs
// Synthetic accounts, prices and keys only. Never point it at a Supabase project.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { statSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { promisify } from 'node:util'

const exec = promisify(execFile)
const socket = process.env.SDC_TEST_PG_SOCKET ?? ''
const port = process.env.SDC_TEST_PG_PORT ?? '54219'
const migration = fileURLToPath(new URL('./sdc_010_ai_budget.sql', import.meta.url))
const account = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const otherAccount = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const user = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'

async function psql(...args) {
  const { stdout } = await exec('psql', ['-XAt', '-h', socket, '-p', port, '-d', 'postgres', '-v', 'ON_ERROR_STOP=1', ...args], {
    env: { PATH: process.env.PATH },
  })
  return stdout.trim()
}
const sql = (statement) => psql('-c', statement)
const asService = (statement) => sql(`set role service_role; ${statement}`).then((out) => out.split('\n').at(1) ?? '')

// 1 000 input tokens at 3 USD/M plus 400 output at 15 USD/M: 3 000 + 6 000 micros.
const reserve = (key, { acct = account, provider = 'anthropic', model = 'claude-synthetic', feature = 'reply_suggestion', execution = 'mock', input = 1000 } = {}) =>
  asService(`select public.sdc_reserve_ai_budget('${acct}','${provider}','${model}','${key}','${feature}','${execution}',${input},'${user}',null)`)
const finish = (id, outcome, input = 'null', output = 'null', acct = account) =>
  asService(`select public.sdc_finish_ai_attempt('${id}','${acct}','${outcome}',${input},${output},'synthetic_code')`)
const usage = (columns = 'daily_micros_used,monthly_micros_used,held_micros,unresolved,unknown') =>
  sql(`select ${columns} from public.sdc_ai_budget_usage('${account}','anthropic')`)

test('sdc_010: approvals, atomic reservations, reconciliation and least privilege', { skip: !socket }, async () => {
  assert.match(socket, /^\/(?:private\/)?tmp\/sdc8e-pg\.[A-Za-z0-9]+$/)
  assert.match(port, /^\d{4,5}$/)
  assert.equal(statSync(`${socket}/.s.PGSQL.${port}`).isSocket(), true)
  assert.equal(await sql("select coalesce(to_regclass('public.sdc_ai_budget_attempts')::text, 'fresh')"), 'fresh')
  // Supabase roles and the upstream knowledge table (030) the approval references, when absent.
  await sql(`do $$ begin
    if not exists (select from pg_roles where rolname = 'anon') then create role anon nologin; end if;
    if not exists (select from pg_roles where rolname = 'authenticated') then create role authenticated nologin; end if;
    if not exists (select from pg_roles where rolname = 'service_role') then create role service_role nologin; end if;
  end $$;
  alter role service_role bypassrls;
  create table if not exists public.ai_knowledge_documents (id uuid primary key, account_id uuid not null, title text not null, content text not null);
  grant usage on schema public to anon, authenticated, service_role;`)
  await psql('-f', migration)
  await psql('-f', migration) // idempotent re-run

  // Least privilege: no API role writes approvals or attempts, anon cannot reserve, nobody but the owner settles.
  await assert.rejects(sql(`set role anon; select public.sdc_reserve_ai_budget('${account}','anthropic','m','anon-key-0000000000','rewrite','mock',10,null,null)`), /permission denied/)
  await assert.rejects(sql(`set role authenticated; select * from public.sdc_ai_budget_status('${account}')`), /permission denied/)
  await assert.rejects(sql(`set role service_role; insert into public.sdc_ai_budget_approvals (account_id,provider,model,approval_ref,approved_by,rate_card_ref,currency,input_micros_per_mtok,output_micros_per_mtok,max_input_tokens,max_output_tokens,daily_tokens,monthly_tokens,daily_micros,monthly_micros,expires_at) values ('${account}','openai','m','approval-ref','op','rate-card-ref','USD',1,1,256,32,1,1,1,1,now()+interval '1 day')`), /permission denied/)
  await assert.rejects(sql(`set role service_role; update public.sdc_ai_budget_attempts set state='released'`), /permission denied/)
  assert.equal(await reserve('no-approval-key-000'), '')

  // Approval constraints: external needs a data-processing reference; at most 31 days; known features only.
  const approvalColumns = 'account_id,provider,model,enabled,execution_mode,data_processing_ref,approval_ref,approved_by,rate_card_ref,currency,input_micros_per_mtok,output_micros_per_mtok,max_input_tokens,max_output_tokens,daily_tokens,monthly_tokens,daily_micros,monthly_micros,features,expires_at'
  await assert.rejects(sql(`insert into public.sdc_ai_budget_approvals (${approvalColumns}) values ('${account}','openai','gpt-synthetic',true,'external',null,'approval-synthetic','operator','synthetic-rates','USD',1,1,1000,100,1000,1000,10,10,array['rewrite'],now()+interval '1 day')`), /sdc_ai_budget_external_dpa/)
  await assert.rejects(sql(`insert into public.sdc_ai_budget_approvals (${approvalColumns}) values ('${account}','openai','gpt-synthetic',true,'mock',null,'approval-synthetic','operator','synthetic-rates','USD',1,1,1000,100,1000,1000,10,10,array['rewrite'],now()+interval '40 days')`), /sdc_ai_budget_expiry/)
  await assert.rejects(sql(`insert into public.sdc_ai_budget_approvals (${approvalColumns}) values ('${account}','openai','gpt-synthetic',true,'mock',null,'approval-synthetic','operator','synthetic-rates','USD',1,1,1000,100,1000,1000,10,10,array['autoreply'],now()+interval '1 day')`), /sdc_ai_budget_features/)
  await assert.rejects(sql(`insert into public.sdc_ai_budget_approvals (${approvalColumns}) values ('${account}','openai_compatible','m',true,'mock',null,'approval-synthetic','operator','synthetic-rates','USD',1,1,1000,100,1000,1000,10,10,array['rewrite'],now()+interval '1 day')`), /check/)
  await sql(`insert into public.sdc_ai_budget_approvals (${approvalColumns}) values
    ('${account}','anthropic','claude-synthetic',true,'mock',null,'approval-synthetic','operator','synthetic-rates','USD',3000000,15000000,2000,400,1000000,5000000,18000,30000,array['reply_suggestion','rewrite'],now()+interval '7 days'),
    ('${account}','openai','gpt-synthetic',true,'external','dpa-synthetic-2026','approval-synthetic','operator','synthetic-rates','USD',1000000,1000000,1000,100,100000,100000,100000,100000,array['translate'],now()+interval '7 days')`)

  // Scope: account, provider, model, execution, feature and the input limit must all match.
  assert.equal(await reserve('other-account-key-0', { acct: otherAccount }), '')
  assert.equal(await reserve('wrong-model-key-000', { model: 'claude-other' }), '')
  assert.equal(await reserve('wrong-exec-key-0000', { execution: 'external' }), '')
  assert.equal(await reserve('wrong-feature-key-0', { feature: 'translate' }), '')
  assert.equal(await reserve('too-large-key-00000', { input: 2001 }), '')
  assert.equal(await reserve('zero-input-key-0000', { input: 0 }), '')
  assert.ok(await reserve('external-ok-key-000', { provider: 'openai', model: 'gpt-synthetic', feature: 'translate', execution: 'external', input: 100 }))

  // Concurrency: the 18 000 micro daily cap fits two 9 000 micro worst cases, whatever the interleaving.
  const parallel = (await Promise.all(Array.from({ length: 8 }, (_, i) => reserve(`parallel-key-${i}-0000`)))).filter(Boolean)
  assert.equal(parallel.length, 2)
  assert.equal(await usage(), '18000|18000|18000|2|0')
  // One request key reserves at most once, even concurrently.
  await sql(`update public.sdc_ai_budget_approvals set daily_micros=100000, monthly_micros=100000 where account_id='${account}' and provider='anthropic'`)
  const duplicates = (await Promise.all(Array.from({ length: 5 }, () => reserve('identical-key-00000')))).filter(Boolean)
  assert.equal(duplicates.length, 1)

  // Success charges reported usage at the copied prices, once, for the right account only.
  assert.equal(await finish(parallel[0], 'succeeded', 800, 50, otherAccount), '')
  assert.equal(await finish(parallel[0], 'succeeded', 800, 50), 'succeeded')
  assert.equal(await finish(parallel[0], 'released'), '', 'a finished attempt is never released')
  assert.equal(await sql(`select charged_micros,charged_tokens,usage_reported from public.sdc_ai_budget_attempts where id='${parallel[0]}'`), '3150|850|t')
  // Prices changed later never re-price an earlier reservation.
  await sql(`update public.sdc_ai_budget_approvals set input_micros_per_mtok=6000000 where account_id='${account}' and provider='anthropic'`)
  assert.equal(await finish(duplicates[0], 'succeeded'), 'succeeded')
  assert.equal(await sql(`select charged_micros=reserved_micros, reserved_micros, usage_reported from public.sdc_ai_budget_attempts where id='${duplicates[0]}'`), 't|9000|f')
  // A definite refusal releases the hold; an unknown outcome keeps it and can no longer be finished.
  assert.equal(await finish(parallel[1], 'unknown'), 'unknown')
  assert.equal(await finish(parallel[1], 'succeeded', 1, 1), '')
  assert.equal(await finish(parallel[1], 'released'), '')
  const released = await reserve('released-key-000000')
  assert.equal(await finish(released, 'released'), 'released')
  assert.equal(await usage(), '21150|21150|9000|1|1')

  // Caps: tokens as well as spend; disabled, paused and expired approvals refuse.
  await sql(`update public.sdc_ai_budget_approvals set daily_tokens=1500 where account_id='${account}' and provider='anthropic'`)
  assert.equal(await reserve('token-cap-key-00000'), '')
  await sql(`update public.sdc_ai_budget_approvals set daily_tokens=1000000, paused=true where account_id='${account}' and provider='anthropic'`)
  assert.equal(await reserve('paused-key-00000000'), '')
  await sql(`update public.sdc_ai_budget_approvals set paused=false, enabled=false where account_id='${account}' and provider='anthropic'`)
  assert.equal(await reserve('disabled-key-000000'), '')
  await sql(`update public.sdc_ai_budget_approvals set enabled=true, approved_at=now()-interval '3 days', expires_at=now()-interval '1 day' where account_id='${account}' and provider='anthropic'`)
  assert.equal(await reserve('expired-key-0000000'), '')
  await sql(`update public.sdc_ai_budget_approvals set expires_at=now()+interval '1 day' where account_id='${account}' and provider='anthropic'`)

  // Finished attempts count on their finishing date; unresolved holds count in every period.
  await sql(`update public.sdc_ai_budget_attempts set finished_at=now()-interval '40 days' where id='${parallel[0]}'`)
  await sql(`update public.sdc_ai_budget_attempts set reserved_at=now()-interval '40 days' where id='${parallel[1]}'`)
  assert.equal(await usage('monthly_micros_used,held_micros'), '18000|9000')

  // Operator settlement only: not for API roles, not while in flight, with a reference, once.
  await assert.rejects(sql(`set role service_role; select public.sdc_settle_ai_attempt('${parallel[1]}',4000,null,'provider-invoice-2026-12')`), /permission denied/)
  const inFlight = await reserve('in-flight-key-00000', { input: 100 })
  assert.equal(await sql(`select public.sdc_settle_ai_attempt('${inFlight}',0,null,'provider-invoice-2026-12')`), 'f')
  assert.equal(await sql(`select public.sdc_settle_ai_attempt('${parallel[1]}',4000,null,'short')`), 'f')
  assert.equal(await sql(`select public.sdc_settle_ai_attempt('${parallel[1]}',4000,900,'provider-invoice-2026-12')`), 't')
  assert.equal(await sql(`select public.sdc_settle_ai_attempt('${parallel[1]}',1,null,'provider-invoice-2026-12')`), 'f')
  assert.equal(await sql(`select state,charged_micros,charged_tokens from public.sdc_ai_budget_attempts where id='${parallel[1]}'`), 'settled|4000|900')
  assert.equal(await sql(`select public.sdc_settle_ai_attempt('${released}',0,null,'provider-invoice-2026-12')`), 'f', 'a released hold is never settled')

  // Status exposes whether a data-processing reference exists, never its value.
  const status = await asService(`select provider||':'||has_data_processing_ref||':'||unknown from public.sdc_ai_budget_status('${account}')`)
  assert.equal(status, 'anthropic:false:0')
  assert.doesNotMatch(await asService(`select row_to_json(s)::text from public.sdc_ai_budget_status('${account}') s where provider='openai'`), /dpa-synthetic/)

  // Settings and knowledge approvals: service role reads and writes; anon cannot.
  await asService(`insert into public.sdc_ai_assist_settings (account_id, rewrite, paused) values ('${account}', true, true)`)
  await assert.rejects(sql(`set role anon; select * from public.sdc_ai_assist_settings`), /permission denied/)
  await sql(`insert into public.ai_knowledge_documents (id, account_id, title, content) values ('dddddddd-dddd-4ddd-8ddd-dddddddddddd','${account}','Hours','Mon-Sat 9 to 6')`)
  await assert.rejects(asService(`insert into public.sdc_ai_knowledge_approvals (document_id, account_id, category, content_sha256) values ('dddddddd-dddd-4ddd-8ddd-dddddddddddd','${account}','prescriptions','${'a'.repeat(64)}')`), /check/)
  await asService(`insert into public.sdc_ai_knowledge_approvals (document_id, account_id, category, content_sha256) values ('dddddddd-dddd-4ddd-8ddd-dddddddddddd','${account}','business_hours','${'a'.repeat(64)}')`)
  await sql(`delete from public.ai_knowledge_documents where id='dddddddd-dddd-4ddd-8ddd-dddddddddddd'`)
  assert.equal(await sql('select count(*) from public.sdc_ai_knowledge_approvals'), '0', 'deleting a document removes its approval')
})
