// Opt in against a fresh, disposable PostgreSQL server on a private Unix socket.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { statSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { promisify } from 'node:util'

const exec = promisify(execFile)
const socket = process.env.SDC_TEST_PG_SOCKET ?? ''
const port = process.env.SDC_TEST_PG_PORT ?? '54219'
const migration = fileURLToPath(new URL('./sdc_006_sender_budget.sql', import.meta.url))
const templateMigration = fileURLToPath(new URL('./sdc_007_template_budget.sql', import.meta.url))
const automationMigration = fileURLToPath(new URL('./sdc_009_automation_budget.sql', import.meta.url))
const bootstrap = fileURLToPath(new URL('./pg-bootstrap.sql', import.meta.url))
const consentMigration = fileURLToPath(new URL('./sdc_002_contact_consent.sql', import.meta.url))
const campaignMigration = fileURLToPath(new URL('./sdc_011_marketing_campaigns.sql', import.meta.url))
const account = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const otherAccount = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'

async function psql(...args) {
  const { stdout } = await exec('psql', ['-XAt', '-h', socket, '-p', port, '-d', 'postgres', '-v', 'ON_ERROR_STOP=1', ...args], {
    env: { PATH: process.env.PATH },
  })
  return stdout.trim()
}

async function sql(statement) {
  return psql('-c', statement)
}

const reserve = (sender, key, feature = 'manual_text', scopedAccount = account, waba = '101') => sql(`
  set role service_role;
  select public.sdc_reserve_sender_budget('${sender}','${waba}','${scopedAccount}','${key}','${feature}');
`).then(result => result.split('\n').at(1) ?? '')

test('sender-wide budgets refuse unapproved, duplicate and concurrent over-cap submissions', { skip: !socket }, async () => {
  assert.match(socket, /^\/(?:private\/)?tmp\/sdc8e-pg\.[A-Za-z0-9]+$/)
  assert.match(port, /^\d{4,5}$/)
  assert.equal(statSync(`${socket}/.s.PGSQL.${port}`).isSocket(), true)
  assert.equal(await sql("select coalesce(to_regclass('public.sdc_sender_budget_attempts')::text, 'fresh')"), 'fresh')
  await psql('-f', migration)
  await assert.rejects(sql(`set role anon; select public.sdc_reserve_sender_budget('901','101','${account}','test-key-denied','manual_text');`), /permission denied/)
  await assert.rejects(sql('set role service_role; update public.sdc_sender_budget_approvals set enabled=true;'), /permission denied/)
  assert.equal(await reserve('901', 'test-key-missing'), '')
  await sql(`insert into public.sdc_sender_budget_approvals
    (phone_number_id,waba_id,account_id,enabled,approval_ref,approved_by,rate_card_ref,expires_at,daily_micros,monthly_micros,service_ceiling_micros,features)
    values ('901','101','${account}',true,'approved-synthetic','operator','synthetic-rates',now()+interval '1 day',2000000,3000000,1000000,array['manual_text','manual_media']),
      ('902','101','${account}',true,'approved-synthetic','operator','synthetic-rates',now()+interval '1 day',1000000,1000000,1000000,array['manual_text']),
      ('903','101','${account}',true,'approved-synthetic','operator','synthetic-rates',now()+interval '1 day',2000000,3000000,1000000,array['manual_text']);`)
  assert.equal(await reserve('901', 'test-key-other-account', 'manual_text', otherAccount), '')
  assert.equal(await reserve('901', 'test-key-wrong-waba', 'manual_text', account, '999'), '')
  assert.equal(await reserve('902', 'test-key-feature', 'manual_media'), '')
  const duplicates = await Promise.all(Array.from({ length: 5 }, () => reserve('903', 'test-key-identical')))
  assert.equal(duplicates.filter(Boolean).length, 1)
  const attempts = await Promise.all(Array.from({ length: 8 }, (_, index) => reserve('901', `multi-client-${index}`, index % 2 === 0 ? 'manual_text' : 'manual_media')))
  const accepted = attempts.filter(Boolean)
  assert.equal(accepted.length, 2)
  assert.equal(await sql(`select daily_used,monthly_used,unresolved from public.sdc_sender_budget_usage('901','${account}')`), '2000000|2000000|2')

  await sql(`select public.sdc_observe_sender_delivery('${accepted[0]}','901','${otherAccount}','wamid.synthetic',now(),'service',false)`)
  assert.equal(await sql(`select unresolved from public.sdc_sender_budget_usage('901','${account}')`), '2')
  await sql(`select public.sdc_observe_sender_delivery('${accepted[0]}','901','${account}','wamid.synthetic',now(),'service',false)`)
  await sql(`select public.sdc_observe_sender_delivery('${accepted[0]}','901','${account}','wamid.other',now(),'other',true)`)
  assert.equal(await sql(`select meta_message_id,reported_billable,reserved_micros from public.sdc_sender_budget_attempts where id='${accepted[0]}'`), 'wamid.synthetic|f|1000000')
  assert.equal(await reserve('901', 'test-key-no-refund'), '')

  await sql(`update public.sdc_sender_budget_attempts set reserved_at=now()-interval '2 months' where id='${accepted[1]}'`)
  assert.equal(await sql(`select unresolved from public.sdc_sender_budget_usage('901','${account}')`), '1')
  await sql(`update public.sdc_sender_budget_attempts set delivered_at=date_trunc('month', now() at time zone 'Asia/Kolkata') at time zone 'Asia/Kolkata' where id='${accepted[0]}'`)
  assert.equal(await sql(`select monthly_used from public.sdc_sender_budget_usage('901','${account}')`), '2000000')
  await sql(`update public.sdc_sender_budget_approvals set daily_micros=3000000 where phone_number_id='901'`)
  assert.ok(await reserve('901', 'test-key-monthly-cap'))
  assert.equal(await reserve('901', 'test-key-monthly-overflow'), '')
  await sql(`update public.sdc_sender_budget_approvals set enabled=false where phone_number_id='902'`)
  assert.equal(await reserve('902', 'test-key-kill-switch'), '')
  await sql(`update public.sdc_sender_budget_approvals set enabled=true,approved_at=now()-interval '2 days',expires_at=now()-interval '1 day' where phone_number_id='902'`)
  assert.equal(await reserve('902', 'test-key-expired'), '')
})

// Runs after the sdc_006 test above, on the same disposable server (node:test runs a file's tests in order).
test('sdc_007: template ceilings, definite-refusal release, acceptance and operator settlement', { skip: !socket }, async () => {
  await psql('-f', templateMigration)
  await psql('-f', templateMigration) // idempotent re-run
  await sql(`insert into public.sdc_sender_budget_approvals
    (phone_number_id,waba_id,account_id,enabled,approval_ref,approved_by,rate_card_ref,expires_at,daily_micros,monthly_micros,service_ceiling_micros,template_ceiling_micros,features)
    values ('911','101','${account}',true,'approved-synthetic','operator','synthetic-rates',now()+interval '1 day',3000000,5000000,100000,1150000,array['manual_text','utility_template','welcome','reminder']),
      ('912','101','${account}',true,'approved-synthetic','operator','synthetic-rates',now()+interval '1 day',3000000,5000000,100000,null,array['manual_text','utility_template','reminder']);`)
  await assert.rejects(sql(`update public.sdc_sender_budget_approvals set template_ceiling_micros=4000000 where phone_number_id='911'`), /sdc_sender_budget_template_ceiling/)
  await assert.rejects(sql(`update public.sdc_sender_budget_approvals set features=array['broadcast'] where phone_number_id='911'`), /sdc_sender_budget_features/)
  // No approved template ceiling: templates and reminders are refused; text keeps the service ceiling.
  assert.equal(await reserve('912', 'tpl-no-ceiling', 'utility_template'), '')
  assert.equal(await reserve('912', 'rem-no-ceiling', 'reminder'), '')
  assert.ok(await reserve('912', 'text-service-ceiling', 'manual_text'))
  // Concurrent template submissions never exceed the daily cap: two ceilings of 1.15 fit in 3.00.
  const templates = (await Promise.all(Array.from({ length: 6 }, (_, index) => reserve('911', `tpl-race-${index}`, index % 2 ? 'reminder' : 'utility_template')))).filter(Boolean)
  assert.equal(templates.length, 2)
  assert.equal(await sql(`select daily_used,template_ceiling from public.sdc_sender_budget_usage('911','${account}')`), '2300000|1150000')
  // The request key bounds stay enforced: 8 to 250 characters (every application key is 8 to 200).
  await assert.rejects(reserve('911', 'short', 'manual_text'), /sdc_sender_budget_attempts_request_key_check/)
  await assert.rejects(reserve('911', 'k'.repeat(251), 'manual_text'), /sdc_sender_budget_attempts_request_key_check/)
  const welcome = await reserve('911', 'welcome-1', 'welcome')
  assert.ok(welcome)
  assert.equal(await sql(`select reserved_micros from public.sdc_sender_budget_attempts where id='${welcome}'`), '100000')
  // A definite Meta refusal releases the hold once; never for another account or an accepted attempt.
  const release = (id, scoped = account) => sql(`set role service_role; select public.sdc_release_sender_attempt('${id}','911','${scoped}')`).then((out) => out.split('\n').at(1))
  assert.equal(await release(templates[0], otherAccount), 'f')
  assert.equal(await release(templates[0]), 't')
  assert.equal(await release(templates[0]), 'f')
  assert.equal(await sql(`select daily_used from public.sdc_sender_budget_usage('911','${account}')`), '1250000')
  assert.equal(await sql(`set role service_role; select public.sdc_accept_sender_attempt('${templates[1]}','911','${account}','wamid.tpl1')`).then((out) => out.split('\n').at(1)), 't')
  assert.equal(await release(templates[1]), 'f', 'an accepted message is never released')
  await sql(`set role service_role; select public.sdc_observe_sender_failure('${templates[1]}','911','${account}','wamid.tpl1')`)
  assert.equal(await sql(`select failed_at is not null, reserved_micros from public.sdc_sender_budget_attempts where id='${templates[1]}'`), 't|1150000', 'a failure keeps the hold')
  // An unknown outcome (no acceptance) older than an hour is never released automatically.
  const stale = await reserve('911', 'tpl-unknown', 'utility_template')
  await sql(`update public.sdc_sender_budget_attempts set reserved_at=now()-interval '2 hours' where id='${stale}'`)
  assert.equal(await release(stale), 'f')
  // Settlement: operator only, once, never above the hold.
  await assert.rejects(sql(`set role service_role; select public.sdc_settle_sender_attempt('${templates[1]}',920000,'meta-invoice-2026-12')`), /permission denied/)
  assert.equal(await sql(`select public.sdc_settle_sender_attempt('${templates[1]}',2000000,'meta-invoice-2026-12')`), 'f')
  assert.equal(await sql(`select public.sdc_settle_sender_attempt('${templates[1]}',920000,'short')`), 'f')
  assert.equal(await sql(`select public.sdc_settle_sender_attempt('${templates[1]}',920000,'meta-invoice-2026-12')`), 't')
  assert.equal(await sql(`select public.sdc_settle_sender_attempt('${templates[1]}',900000,'meta-invoice-2026-12')`), 'f')
  assert.equal(await sql(`select public.sdc_settle_sender_attempt('${templates[0]}',0,'meta-invoice-2026-12')`), 'f', 'a released hold is never settled')
  assert.equal(await sql(`select daily_used,unresolved from public.sdc_sender_budget_usage('911','${account}')`), '2170000|2')
  await assert.rejects(sql(`set role anon; select public.sdc_accept_sender_attempt('${welcome}','911','${account}','wamid.x')`), /permission denied/)

  // Daily boundary (Asia/Kolkata): a delivery signed one second before today's midnight leaves today's usage
  // and stops being unresolved; it leaves this month's usage only when today is the 1st.
  const firstOfMonth = (await sql(`select extract(day from now() at time zone 'Asia/Kolkata') = 1`)) === 't'
  await sql(`update public.sdc_sender_budget_attempts set accepted_at = now(), meta_message_id = 'wamid.welcome',
    delivered_at = (date_trunc('day', now() at time zone 'Asia/Kolkata') - interval '1 second') at time zone 'Asia/Kolkata',
    reserved_at = (date_trunc('day', now() at time zone 'Asia/Kolkata') - interval '2 seconds') at time zone 'Asia/Kolkata'
    where id = '${welcome}'`)
  assert.equal(await sql(`select daily_used,monthly_used,unresolved from public.sdc_sender_budget_usage('911','${account}')`),
    `2070000|${firstOfMonth ? 2070000 : 2170000}|1`)
})

// Runs after the sdc_007 test above, on the same disposable server.
test('sdc_009: workflow and Meta Flow features keep their own ceilings and every earlier rule', { skip: !socket }, async () => {
  await psql('-f', automationMigration)
  await psql('-f', automationMigration) // idempotent re-run
  await sql(`insert into public.sdc_sender_budget_approvals
    (phone_number_id,waba_id,account_id,enabled,approval_ref,approved_by,rate_card_ref,expires_at,daily_micros,monthly_micros,service_ceiling_micros,template_ceiling_micros,features)
    values ('921','101','${account}',true,'approved-synthetic','operator','synthetic-rates',now()+interval '1 day',2500000,5000000,100000,1150000,array['automation','automation_template','meta_flow']),
      ('922','101','${account}',true,'approved-synthetic','operator','synthetic-rates',now()+interval '1 day',3000000,5000000,100000,null,array['automation','automation_template']);`)
  await assert.rejects(sql(`update public.sdc_sender_budget_approvals set features=array['broadcast'] where phone_number_id='921'`), /sdc_sender_budget_features/)
  // A feature not approved for this sender is refused; earlier features stay valid on other senders.
  assert.equal(await reserve('921', 'auto-manual-text', 'manual_text'), '')
  assert.ok(await reserve('911', 'legacy-text-after-009', 'manual_text'))
  // automation_template uses the template ceiling and is refused without one.
  assert.equal(await reserve('922', 'auto-tpl-no-ceiling', 'automation_template'), '')
  assert.ok(await reserve('922', 'auto-text-service', 'automation'))
  const flow = await reserve('921', 'flow-key-1', 'meta_flow')
  assert.ok(flow)
  assert.equal(await sql(`select reserved_micros from public.sdc_sender_budget_attempts where id='${flow}'`), '100000')
  // Concurrent automation templates never exceed the daily cap: 0.10 + two ceilings of 1.15 fit in 2.50.
  const templates = (await Promise.all(Array.from({ length: 5 }, (_, index) => reserve('921', `auto-tpl-${index}`, 'automation_template')))).filter(Boolean)
  assert.equal(templates.length, 2)
  assert.equal(await reserve('921', 'flow-key-1', 'meta_flow'), '', 'a request key reserves at most once')
  await assert.rejects(sql(`set role anon; select public.sdc_reserve_sender_budget('921','101','${account}','anon-key-009','meta_flow');`), /permission denied/)
})

// Runs after the sdc_009 test above: the same database, with its live attempts, upgraded to sdc_011.
test('sequential upgrade: sdc_011 on live sdc_006–sdc_009 data keeps every hold and rule', { skip: !socket }, async () => {
  const usageAll = () => sql(`select string_agg(p.phone_number_id || ':' || u.daily_used || ':' || u.monthly_used || ':' || u.unresolved, ','
    order by p.phone_number_id) from public.sdc_sender_budget_approvals p, lateral public.sdc_sender_budget_usage(p.phone_number_id, p.account_id) u`)
  const before = await usageAll()
  const attempts = await sql('select count(*), sum(reserved_micros) from public.sdc_sender_budget_attempts')
  const unknown = await sql(`select id from public.sdc_sender_budget_attempts where request_key = 'tpl-unknown'`)
  await psql('-f', bootstrap)
  await psql('-f', consentMigration)
  await psql('-f', campaignMigration)
  assert.equal(await usageAll(), before, 'usage of every sender is unchanged by the upgrade')
  assert.equal(await sql('select count(*), sum(reserved_micros) from public.sdc_sender_budget_attempts'), attempts)
  assert.equal(await sql(`select campaign_held from public.sdc_sender_budget_usage('921','${account}')`), '0')
  // Earlier features keep their ceilings; marketing is refused on the generic path even when approved.
  await sql(`update public.sdc_sender_budget_approvals set features = features || '{marketing_template}', marketing_ceiling_micros = 100000
    where phone_number_id = '921'`)
  assert.equal(await reserve('921', 'upgrade-generic-marketing', 'marketing_template'), '')
  const flow = await reserve('921', 'upgrade-flow-key', 'meta_flow')
  assert.ok(flow)
  assert.equal(await sql(`select reserved_micros, campaign_id is null from public.sdc_sender_budget_attempts where id = '${flow}'`), '100000|t')
  // The unknown outcome recorded before the upgrade is still held, never released, and settles once.
  const release = (id) => sql(`set role service_role; select public.sdc_release_sender_attempt('${id}','911','${account}')`).then((out) => out.split('\n').at(1))
  assert.equal(await release(unknown), 'f')
  assert.equal(await sql(`select public.sdc_settle_sender_attempt('${unknown}', 500000, 'meta-invoice-2026-12-upgrade')`), 't')
  assert.equal(await sql(`select public.sdc_settle_sender_attempt('${unknown}', 400000, 'meta-invoice-2026-12-upgrade')`), 'f')
})
