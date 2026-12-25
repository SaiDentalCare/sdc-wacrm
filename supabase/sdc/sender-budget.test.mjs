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
