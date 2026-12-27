// SDC Phase 9H (sdc_011). Opt in against a fresh, disposable PostgreSQL server on a private Unix socket:
//   SDC_TEST_PG_SOCKET=<private-disposable-socket> node --test supabase/sdc/campaigns.test.mjs
// or run every SQL test on its own fresh server:  supabase/sdc/run-pg-tests.sh
// Synthetic accounts, contacts, prices and keys only. Never point it at a Supabase project.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { statSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { promisify } from 'node:util'

const exec = promisify(execFile)
const socket = process.env.SDC_TEST_PG_SOCKET ?? ''
const port = process.env.SDC_TEST_PG_PORT ?? '54219'
const file = (name) => fileURLToPath(new URL(`./${name}`, import.meta.url))
const account = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const otherAccount = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const user = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const contact = (n) => `dddddddd-dddd-4ddd-8ddd-${String(n).padStart(12, '0')}`
const campaignId = (n) => `eeeeeeee-eeee-4eee-8eee-${String(n).padStart(12, '0')}`
const otherContact = 'ffffffff-ffff-4fff-8fff-ffffffffffff'
const M = 1_000_000

async function psql(...args) {
  const { stdout } = await exec('psql', ['-XAt', '-h', socket, '-p', port, '-d', 'postgres', '-v', 'ON_ERROR_STOP=1', ...args], {
    env: { PATH: process.env.PATH },
  })
  return stdout.trim()
}
const sql = (statement) => psql('-c', statement)
const asService = (statement) => sql(`set role service_role; ${statement}`).then((out) => out.split('\n').slice(1).join('\n'))

const marketing = (who, status, source, at, evidence = null, acct = account) => asService(`select status, applied from
  public.sdc_set_marketing_consent('${acct}','${who}','${status}','${source}',${at},
  ${evidence ? `'${evidence[0]}','${evidence[1]}','${evidence[2]}'` : 'null,null,null'},'synthetic')`)
const hold = (id, micros, unit, acct = account) =>
  asService(`select public.sdc_reserve_campaign_hold('901','101','${acct}','${id}',${micros},${unit})`)
const send = (id, key, acct = account) => asService(`select public.sdc_reserve_campaign_send('901','101','${acct}','${key}','${id}')`)
const generic = (key, feature = 'manual_text') => asService(`select public.sdc_reserve_sender_budget('901','101','${account}','${key}','${feature}')`)
const usage = (columns = 'daily_used,monthly_used,campaign_held') => sql(`select ${columns} from public.sdc_sender_budget_usage('901','${account}')`)

/** An approved campaign (superuser seed: the approval is written by the server in the app). */
async function campaign(n, { eligible = 3, unit = M, execution = 'live', status = 'approved', acct = account } = {}) {
  const live = execution === 'live'
  await sql(`insert into public.sdc_campaigns (id, account_id, name, status, template_name, template_language, template_content_hash,
      execution, approved_revision, approval_hash, audience_hash, approved_by, approved_at, eligible_count, unit_micros, max_spend_micros,
      rate_card_ref, sender_phone_number_id)
    values ('${campaignId(n)}','${acct}','Synthetic offer ${n}','${status}','spring_offer','en','${'a'.repeat(64)}','${execution}',1,
      '${'b'.repeat(64)}','${'c'.repeat(64)}','${user}',now(),${eligible},${live ? unit : 0},${live ? eligible * unit : 0},
      ${live ? "'synthetic-rate-card'" : 'null'},${live ? "'901'" : 'null'})`)
  return campaignId(n)
}
/** New recipients of a campaign, already claimed (`sending`) by a dispatcher. Returns only their request keys. */
async function recipients(id, count, state = 'sending', acct = account) {
  return (await sql(`with added as (
      insert into public.sdc_campaign_recipients (id, campaign_id, account_id, revision, contact_id, phone_hash, state, request_key)
      select r, '${id}', '${acct}', 1, null, repeat('a', 64), '${state}', 'sdcm:${id}:' || r from (select gen_random_uuid() as r from generate_series(1, ${count})) s
      returning request_key)
    select request_key from added order by request_key`)).split('\n')
}

test('sdc_011: least privilege, marketing consent ordering and STOP', { skip: !socket }, async () => {
  assert.match(socket, /^\/(?:private\/)?tmp\/sdc8e-pg\.[A-Za-z0-9]+$/)
  assert.match(port, /^\d{4,5}$/)
  assert.equal(statSync(`${socket}/.s.PGSQL.${port}`).isSocket(), true)
  assert.equal(await sql("select coalesce(to_regclass('public.sdc_campaigns')::text, 'fresh')"), 'fresh')
  await psql('-f', file('pg-bootstrap.sql'))
  for (const name of ['sdc_002_contact_consent.sql', 'sdc_006_sender_budget.sql', 'sdc_007_template_budget.sql',
    'sdc_009_automation_budget.sql', 'sdc_011_marketing_campaigns.sql', 'sdc_011_marketing_campaigns.sql']) {
    await psql('-f', file(name))
  }
  await sql(`insert into public.accounts (id) values ('${account}'), ('${otherAccount}');
    insert into public.contacts (id, account_id, phone) select ('dddddddd-dddd-4ddd-8ddd-' || lpad(n::text, 12, '0'))::uuid, '${account}', '9198000000' || n
      from generate_series(1, 4) n;
    insert into public.contacts (id, account_id, phone) values ('${otherContact}', '${otherAccount}', '919800009999');`)

  for (const table of ['sdc_campaigns', 'sdc_campaign_recipients', 'sdc_campaign_settings', 'sdc_campaign_budget_holds', 'sdc_marketing_consent']) {
    await assert.rejects(sql(`set role anon; select 1 from public.${table}`), /permission denied/)
    await assert.rejects(sql(`set role authenticated; select 1 from public.${table}`), /permission denied/)
  }
  await assert.rejects(sql(`set role authenticated; select public.sdc_reserve_campaign_send('901','101','${account}','k','${campaignId(1)}')`), /permission denied/)
  await assert.rejects(asService(`insert into public.sdc_campaign_budget_holds (campaign_id, phone_number_id, account_id, held_micros, unit_micros,
    approval_ref, approved_by, rate_card_ref) values ('${campaignId(1)}','901','${account}',1,1,'a','b','c')`), /permission denied/)
  await assert.rejects(asService(`update public.sdc_marketing_consent set status = 'opted_in'`), /permission denied/)
  await assert.rejects(asService(`select public.sdc_marketing_consent_follow_stop()`), /permission denied/)

  // An opt-in needs evidence and an admin/API source; a keyword can only opt out.
  await assert.rejects(marketing(contact(1), 'opted_in', 'admin', 'now()'), /evidence required/)
  await assert.rejects(marketing(contact(1), 'opted_in', 'keyword', 'now()', ['written_form', 'FORM-0001', 'user:synthetic']), /evidence required/)
  await assert.rejects(marketing(otherContact, 'opted_out', 'admin', 'now()'), /contact not in account/)
  // Fixed past times, so ordering and the tie do not depend on each session's clock.
  const t0 = "'2026-01-01T09:00:00Z'", t1 = "'2026-01-01T10:00:00Z'"
  assert.equal(await marketing(contact(1), 'opted_in', 'admin', t1, ['written_form', 'FORM-0001', 'user:synthetic']), 'opted_in|t')
  assert.equal(await marketing(contact(1), 'opted_out', 'keyword', t0), 'opted_in|f') // older: recorded, not applied
  assert.equal(await marketing(contact(2), 'opted_in', 'api', t1, ['electronic_form', 'EFORM-22', 'api_key:synthetic']), 'opted_in|t')
  assert.equal(await marketing(contact(2), 'opted_in', 'api', t1, ['electronic_form', 'EFORM-23', 'api_key:synthetic']), 'opted_in|f')
  assert.equal(await marketing(contact(2), 'opted_out', 'keyword', t1), 'opted_out|t') // an opt-out wins a tie
  await assert.rejects(marketing(contact(3), 'opted_out', 'keyword', "now() + interval '1 hour'"), /invalid marketing consent change/)

  // A WhatsApp STOP is a marketing opt-out; the later START does not restore marketing consent.
  await asService(`select * from public.sdc_set_contact_consent('${account}','${contact(1)}','opted_out','inbound_keyword','STOP','wamid.stop',now(),null,null,null,'webhook')`)
  assert.equal(await sql(`select status || '|' || source from public.sdc_marketing_consent where contact_id = '${contact(1)}'`), 'opted_out|whatsapp_stop')
  await asService(`select * from public.sdc_set_contact_consent('${account}','${contact(1)}','opted_in','inbound_keyword','START','wamid.start',now() + interval '1 second',null,null,null,'webhook')`)
  assert.equal(await sql(`select status from public.sdc_marketing_consent where contact_id = '${contact(1)}'`), 'opted_out')
  assert.equal(await sql(`select count(*) from public.sdc_marketing_consent_events where contact_id = '${contact(1)}'`), '3')
})

test('sdc_011: campaign holds share the sender-wide budget and refuse concurrent overspending', { skip: !socket }, async () => {
  await sql(`insert into public.sdc_sender_budget_approvals
    (phone_number_id, waba_id, account_id, enabled, approval_ref, approved_by, rate_card_ref, expires_at, daily_micros, monthly_micros,
     service_ceiling_micros, features, marketing_ceiling_micros, marketing_campaign_micros)
    values ('901','101','${account}',true,'approved-synthetic','operator','synthetic-rate-card',now() + interval '1 day',
      ${10 * M},${20 * M},${M},array['manual_text','marketing_template'],${M},${6 * M})`)
  assert.equal(await generic('k-generic-marketing', 'marketing_template'), '')

  const simulated = await campaign(1, { execution: 'simulation', eligible: 2 })
  assert.equal(await hold(simulated, 0, 0), 'f')
  const tooLarge = await campaign(2, { eligible: 7 })
  assert.equal(await hold(tooLarge, 7 * M, M), 'f')
  const wrongUnit = await campaign(3, { eligible: 2, unit: 2 * M })
  assert.equal(await hold(wrongUnit, 4 * M, 2 * M), 'f')
  const first = await campaign(4, { eligible: 6 })
  const second = await campaign(5, { eligible: 6 })
  assert.equal(await hold(first, 6 * M, M, otherAccount), 'f')
  assert.equal(await hold(first, 5 * M, M), 'f') // not the approved amount

  // Two 6-unit campaigns race for a 10-unit daily cap: exactly one holds its full amount.
  const raced = await Promise.all([hold(first, 6 * M, M), hold(second, 6 * M, M)])
  assert.deepEqual(raced.filter((r) => r === 't').length, 1)
  const winner = raced[0] === 't' ? first : second
  assert.equal(await hold(winner, 6 * M, M), 't') // idempotent
  assert.equal(await sql('select count(*) from public.sdc_campaign_budget_holds'), '1')
  assert.equal(await usage(), `${6 * M}|${6 * M}|${6 * M}`)

  // Manual sends can use only what the hold leaves: 4 of 6 concurrent reservations fit.
  const manual = await Promise.all(Array.from({ length: 6 }, (_, i) => generic(`k-manual-${i}`)))
  assert.equal(manual.filter(Boolean).length, 4)
  assert.equal(await usage('daily_used'), `${10 * M}`)

  // Marketing submissions convert the hold; nothing reserves before the campaign runs.
  const keys = await recipients(winner, 6)
  assert.equal(await send(winner, keys[0]), '')
  await sql(`update public.sdc_campaigns set status = 'running', started_at = now() where id = '${winner}'`)
  assert.equal(await send(winner, keys[0], otherAccount), '')
  const converted = await Promise.all([...keys, ...keys].map((key) => send(winner, key)))
  const accepted = converted.filter(Boolean)
  assert.equal(accepted.length, 6)
  assert.equal(new Set(accepted).size, 6)
  assert.equal(await usage(), `${10 * M}|${10 * M}|0`)
  assert.equal(await sql(`select count(*) from public.sdc_sender_budget_attempts where campaign_id = '${winner}' and feature = 'marketing_template'`), '6')

  // The hold is used up: a seventh recipient is refused, and so is a key that is not being sent.
  const [extra] = await recipients(winner, 1)
  const [queued] = await recipients(winner, 1, 'queued')
  assert.equal(await send(winner, extra), '')
  assert.equal(await send(winner, queued), '')

  // A definite Meta refusal returns its unit to the hold; an unknown outcome keeps it.
  const refused = accepted[0]
  assert.equal(await asService(`select public.sdc_release_sender_attempt('${refused}','901','${account}')`), 't')
  assert.equal(await usage('campaign_held'), `${M}`)
  assert.equal(await usage('daily_used'), `${10 * M}`)
  // A changed marketing ceiling, a paused campaign or a lapsed approval refuse the next submission.
  await sql(`update public.sdc_sender_budget_approvals set marketing_ceiling_micros = ${2 * M} where phone_number_id = '901'`)
  assert.equal(await send(winner, extra), '')
  await sql(`update public.sdc_sender_budget_approvals set marketing_ceiling_micros = ${M} where phone_number_id = '901'`)
  await sql(`update public.sdc_campaigns set status = 'paused' where id = '${winner}'`)
  assert.equal(await send(winner, extra), '')
  await sql(`update public.sdc_campaigns set status = 'running' where id = '${winner}'`)
  assert.ok(await send(winner, extra))
  assert.equal(await usage('campaign_held'), '0')

  // Completion releases the unconsumed hold; the attempts keep their holds until settlement.
  const looser = winner === first ? second : first
  assert.equal(await hold(looser, 6 * M, M), 'f')
  assert.equal(await asService(`select public.sdc_release_campaign_hold('${winner}','${account}','completed')`), 't')
  assert.equal(await asService(`select public.sdc_release_campaign_hold('${winner}','${account}','completed')`), 'f')
  assert.equal(await usage(), `${10 * M}|${10 * M}|0`)
  assert.equal(await send(winner, extra), '')
  // Operator settlement (not the service role) of one campaign attempt from the billing record.
  await assert.rejects(asService(`select public.sdc_settle_sender_attempt('${accepted[1]}', 300000, 'billing-synthetic-1')`), /permission denied/)
  assert.equal(await sql(`select public.sdc_settle_sender_attempt('${accepted[1]}', 300000, 'billing-synthetic-1')`), 't')
  assert.equal(await usage('daily_used'), `${10 * M - 700000}`)
})

test('sdc_011: constraints bind keys, approvals and the marketing feature', { skip: !socket }, async () => {
  const id = await campaign(9, { eligible: 1 })
  await assert.rejects(sql(`insert into public.sdc_campaign_recipients (id, campaign_id, account_id, revision, phone_hash, request_key)
    values (gen_random_uuid(), '${id}', '${account}', 1, repeat('a', 64), 'sdcm:${id}:not-this-row')`), /sdc_campaign_recipients_key/)
  await assert.rejects(sql(`insert into public.sdc_campaign_recipients (id, campaign_id, account_id, revision, phone_hash, request_key)
    select r, '${id}', '${account}', 1, 'not-a-hash', 'sdcm:${id}:' || r from (select gen_random_uuid() as r) s`), /phone_hash/)
  await assert.rejects(sql(`insert into public.sdc_campaigns (account_id, name, status, template_name, template_language)
    values ('${account}', 'Unapproved', 'approved', 'spring_offer', 'en')`), /sdc_campaigns_status/)
  await assert.rejects(sql(`update public.sdc_campaigns set max_spend_micros = 1 where id = '${id}'`), /sdc_campaigns_approval/)
  await assert.rejects(sql(`update public.sdc_campaigns set revision = 2 where id = '${id}'`), /sdc_campaigns_approval/)
  await assert.rejects(sql(`insert into public.sdc_sender_budget_attempts (phone_number_id, account_id, request_key, feature, approval_ref,
    approved_by, rate_card_ref, reserved_micros) values ('901','${account}','k-without-campaign','marketing_template','a','b','c',1)`),
    /sdc_sender_budget_attempt_campaign/)
  await assert.rejects(sql(`update public.sdc_sender_budget_approvals set marketing_campaign_micros = 1 where phone_number_id = '901'`),
    /sdc_sender_budget_marketing_campaign/)
  await assert.rejects(sql(`update public.sdc_sender_budget_approvals set features = array['marketing_template','broadcast'] where phone_number_id = '901'`),
    /sdc_sender_budget_features/)
  // Template names: 1-512 of a-z, 0-9 and _ (PostgreSQL caps regex repetition at 255, so the length is separate).
  await sql(`update public.sdc_campaigns set template_name = '${'a_1'.repeat(170)}aa' where id = '${id}'`)
  assert.equal(await sql(`select char_length(template_name) from public.sdc_campaigns where id = '${id}'`), '512')
  for (const bad of ['a'.repeat(513), 'Spring_Offer', 'spring-offer', '']) {
    await assert.rejects(sql(`update public.sdc_campaigns set template_name = '${bad}' where id = '${id}'`), /sdc_campaigns_template_name/, bad.slice(0, 20))
  }
})

test('sdc_011: cancelling a campaign releases its unconsumed hold for every other sender use', { skip: !socket }, async () => {
  await sql(`insert into public.sdc_sender_budget_approvals
    (phone_number_id, waba_id, account_id, enabled, approval_ref, approved_by, rate_card_ref, expires_at, daily_micros, monthly_micros,
     service_ceiling_micros, features, marketing_ceiling_micros, marketing_campaign_micros)
    values ('905','101','${account}',true,'approved-synthetic','operator','synthetic-rate-card',now() + interval '1 day',
      ${5 * M},${10 * M},${M},array['manual_text','marketing_template'],${M},${4 * M})`)
  const id = campaignId(10)
  await sql(`insert into public.sdc_campaigns (id, account_id, name, status, template_name, template_language, template_content_hash,
      execution, approved_revision, approval_hash, audience_hash, approved_by, approved_at, eligible_count, unit_micros, max_spend_micros,
      rate_card_ref, sender_phone_number_id)
    values ('${id}','${account}','Synthetic offer 10','approved','spring_offer','en','${'a'.repeat(64)}','live',1,
      '${'b'.repeat(64)}','${'c'.repeat(64)}','${user}',now(),3,${M},${3 * M},'synthetic-rate-card','905')`)
  const at905 = (columns) => sql(`select ${columns} from public.sdc_sender_budget_usage('905','${account}')`)
  const release = (reason, acct = account) => asService(`select public.sdc_release_campaign_hold('${id}','${acct}','${reason}')`)
  const send905 = (key) => asService(`select public.sdc_reserve_campaign_send('905','101','${account}','${key}','${id}')`)
  const manual905 = (key) => asService(`select public.sdc_reserve_sender_budget('905','101','${account}','${key}','manual_text')`)
  assert.equal(await asService(`select public.sdc_reserve_campaign_hold('905','101','${account}','${id}',${3 * M},${M})`), 't')
  assert.equal(await at905('daily_used,campaign_held'), `${3 * M}|${3 * M}`)
  await sql(`update public.sdc_campaigns set status = 'running', started_at = now() where id = '${id}'`)
  const keys = await recipients(id, 3)
  assert.ok(await send905(keys[0]))
  assert.equal(await at905('daily_used,campaign_held'), `${3 * M}|${2 * M}`)

  await sql(`update public.sdc_campaigns set status = 'cancelled', cancelled_at = now(), end_reason = 'cancelled' where id = '${id}'`)
  assert.equal(await send905(keys[1]), '', 'a cancelled campaign converts nothing more')
  assert.equal(await release('cancelled', otherAccount), 'f', 'another account cannot release the hold')
  assert.equal(await release('cancelled'), 't')
  assert.equal(await release('cancelled'), 'f', 'released once')
  assert.equal(await sql(`select release_reason from public.sdc_campaign_budget_holds where campaign_id = '${id}'`), 'cancelled')
  // The submitted attempt keeps its own hold until settlement; the rest is free for manual sends again.
  assert.equal(await at905('daily_used,campaign_held'), `${M}|0`)
  const manual = await Promise.all(Array.from({ length: 6 }, (_, i) => manual905(`k-after-cancel-${i}`)))
  assert.equal(manual.filter(Boolean).length, 4)
  await sql(`update public.sdc_campaigns set status = 'running' where id = '${id}'`)
  assert.equal(await send905(keys[2]), '', 'a released hold is never reused, even if the row is set running again')
})
