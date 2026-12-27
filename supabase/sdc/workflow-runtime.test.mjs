// KareOps Connect — sdc_008 (workflow runtime and Meta Flow sessions) on a fresh, disposable PostgreSQL server.
// The database guarantees the application relies on, driven with the statements it issues
// (src/lib/sdc/workflows/runtime.ts and publish.ts; src/lib/sdc/meta-flows/definitions.ts, send.ts, endpoint.ts,
// reply.ts): event replay, version binding, run claims fenced by `fence`, lease takeover, one active run per
// workflow and contact, Flow session compare-and-set and expiry, response replay and API-role denial.
// Concurrent cases run on separate connections, each holding its transaction open briefly so the others contend
// for the same row or index entry. Synthetic rows only; no provider is involved.
// Opt in:  SDC_TEST_PG_SOCKET=<private-disposable-socket> node --test supabase/sdc/workflow-runtime.test.mjs
// or run every SQL test on its own fresh server:  supabase/sdc/run-pg-tests.sh
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readdirSync, statSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { before, test } from 'node:test'
import { promisify } from 'node:util'

const exec = promisify(execFile)
const socket = process.env.SDC_TEST_PG_SOCKET ?? ''
const port = process.env.SDC_TEST_PG_PORT ?? '54219'
const dir = fileURLToPath(new URL('.', import.meta.url))
const skip = !socket
const A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const uuid = (prefix) => (n) => `${prefix}-0000-4000-8000-${String(n).padStart(12, '0')}`
const contact = uuid('c0000000'), automation = uuid('a0000000'), version = uuid('d0000000'), event = uuid('e0000000')
const run = uuid('f0000000'), definition = uuid('b0000000'), session = uuid('50000000')
const sha = (value) => createHash('sha256').update(value).digest('hex')
const TABLES = ['sdc_workflow_versions', 'sdc_workflow_controls', 'sdc_workflow_events', 'sdc_workflow_runs',
  'sdc_meta_flow_definitions', 'sdc_meta_flow_sessions', 'sdc_meta_flow_responses']

async function psql(...args) {
  const { stdout } = await exec('psql', ['-XAtq', '-h', socket, '-p', port, '-d', 'postgres', '-v', 'ON_ERROR_STOP=1', ...args], {
    env: { PATH: process.env.PATH },
  })
  return stdout.split('\n').filter(Boolean).join('\n')
}
const sql = (statement) => psql('-c', statement)
const service = (statement) => sql(`set role service_role; ${statement}`)
const refused = (promise) => promise.then(() => '', (err) => String(err.stderr ?? err.message))
const race = (statements) => Promise.all(statements.map((statement) =>
  service(`begin; ${statement}; select pg_sleep(0.3); commit;`).then((out) => ({ out }), (err) => ({ error: String(err.stderr ?? err.message) }))))
const winners = (results) => results.filter((result) => result.out)

const seedWorkflow = (n) => sql(`insert into public.automations (id, account_id) values ('${automation(n)}', '${A}');
  insert into public.sdc_workflow_versions (id, account_id, automation_id, version, definition, content_hash, status)
  values ('${version(n * 10)}', '${A}', '${automation(n)}', 1, '{"entry":"n1"}', '${sha(`workflow-${n}`)}', 'published');`)
const seedEvent = (n, contactId = contact(1)) => service(`insert into public.sdc_workflow_events
  (id, account_id, event_key, source, trigger_type, contact_id, occurred_at)
  values ('${event(n)}', '${A}', 'dental:appointment-${n}:booked', 'dental', 'dental_event', '${contactId}', now())`)
const queueRun = (n, { auto, ver, ev = n, contactId = contact(1), status = 'queued' }) => `insert into public.sdc_workflow_runs
  (id, account_id, automation_id, version_id, event_id, contact_id, status, cursor${status === 'skipped' ? ', end_reason, ended_at' : ''})
  values ('${run(n)}', '${A}', '${auto}', '${ver}', '${event(ev)}', '${contactId}', '${status}', 'n1'${status === 'skipped' ? ", 'already_running', now()" : ''}) returning id`
// runtime.ts claim(): compare-and-set on the fence the worker read, from the status it read.
const claim = (n, owner, fence, from) => `update public.sdc_workflow_runs set status='running', lease_owner='${owner}',
  lease_expires_at=now() + interval '2 minutes', fence=${fence + 1}, updated_at=now()
  where id='${run(n)}' and fence=${fence} and status='${from}' returning lease_owner`
// runtime.ts persist(): every later write of the worker is conditioned on its fence.
const persist = (n, fence, patch) => `update public.sdc_workflow_runs set ${patch}, updated_at=now()
  where id='${run(n)}' and fence=${fence} and status='running' returning id`
const due = (n) => service(`select id from public.sdc_workflow_runs where status in ('queued','waiting') and run_at <= now() and id='${run(n)}'`)
const stale = (n) => service(`select id from public.sdc_workflow_runs where status='running' and lease_expires_at < now() and id='${run(n)}'`)

before(async () => {
  if (skip) return
  assert.match(socket, /^\/(?:private\/)?tmp\/sdc8e-pg\.[A-Za-z0-9]+$/)
  assert.match(port, /^\d{4,5}$/)
  assert.equal(statSync(`${socket}/.s.PGSQL.${port}`).isSocket(), true)
  assert.equal(await sql("select coalesce(to_regclass('public.sdc_workflow_runs')::text, 'fresh')"), 'fresh')
  await psql('-f', `${dir}pg-bootstrap.sql`)
  // As on the hosted project (upstream 064_explicit_api_grants), every new public table starts with signed-in CRUD:
  // the sdc_008 revoke, not the stub bootstrap, is what closes its tables.
  await sql('alter default privileges in schema public grant select, insert, update, delete on tables to authenticated')
  // The accumulated migrations in order (sdc_004 needs the real Supabase schema and is checked by its preflight).
  for (const name of readdirSync(dir).filter((n) => /^sdc_\d{3}_[a-z_]+\.sql$/.test(n) && !n.startsWith('sdc_004')).sort()) {
    await psql('-f', `${dir}${name}`)
  }
  await sql(`insert into public.accounts (id) values ('${A}'), ('${B}');
    insert into public.contacts (id, account_id, phone) values ('${contact(1)}', '${A}', '910000000001'),
      ('${contact(2)}', '${A}', '910000000002'), ('${contact(9)}', '${B}', '910000000009');`)
})

test('workflow events: a replayed or concurrent duplicate event is stored once per account and trigger', { skip }, async () => {
  const key = 'dental:appointment-replayed:booked'
  const insert = (account = A, trigger = 'dental_event') => `insert into public.sdc_workflow_events
    (account_id, event_key, source, trigger_type, contact_id, occurred_at)
    values ('${account}', '${key}', '${trigger === 'tag_added' ? 'tag' : 'dental'}', '${trigger}', '${account === A ? contact(1) : contact(9)}', now())
    returning id`
  const results = await race(Array.from({ length: 6 }, () => insert()))
  assert.equal(winners(results).length, 1)
  for (const result of results.filter((r) => r.error)) assert.match(result.error, /sdc_workflow_events_key/)
  // runtime.ts reads the stored event back by its key after the unique violation.
  assert.equal(await service(`select count(*) from public.sdc_workflow_events
    where account_id='${A}' and event_key='${key}' and trigger_type='dental_event'`), '1')
  // The key is scoped: another trigger type, or another account, is a different event.
  assert.match(await service(insert(A, 'tag_added')), /^[0-9a-f-]{36}$/)
  assert.match(await service(insert(B)), /^[0-9a-f-]{36}$/)
  // The loop guard and the key bounds are enforced by the table, not only by the code.
  assert.match(await refused(service(`insert into public.sdc_workflow_events (account_id, event_key, source, trigger_type, depth, occurred_at)
    values ('${A}', 'tag:depth-four', 'tag', 'tag_added', 4, now())`)), /sdc_workflow_events_depth_check/)
  assert.match(await refused(service(`insert into public.sdc_workflow_events (account_id, event_key, source, trigger_type, occurred_at)
    values ('${A}', 'short', 'dental', 'dental_event', now())`)), /sdc_workflow_events_event_key_check/)
})

test('workflow versions: one published version per workflow, and a run stays bound to the version it started on', { skip }, async () => {
  await sql(`insert into public.automations (id, account_id) values ('${automation(1)}', '${A}'), ('${automation(2)}', '${A}')`)
  const publish = (n, number, { auto = automation(1), status = 'published', hash = sha(`definition-${n}`) } = {}) => `insert into
    public.sdc_workflow_versions (id, account_id, automation_id, version, definition, content_hash, status)
    values ('${version(n)}', '${A}', '${auto}', ${number}, '{"entry":"n1"}', '${hash}', '${status}') returning id`
  await service(publish(1, 1))
  // A second published row, a reused version number or a malformed content hash is refused by the table.
  assert.match(await refused(service(publish(2, 2))), /sdc_workflow_versions_current/)
  assert.match(await refused(service(publish(2, 1, { status: 'superseded' }))), /sdc_workflow_versions_number/)
  assert.match(await refused(service(publish(2, 2, { status: 'superseded', hash: 'not-a-hash' }))), /sdc_workflow_versions_content_hash_check/)
  // publish.ts publishes concurrently-safe: of four publishers racing on another workflow, one version is current.
  const results = await race([11, 12, 13, 14].map((n, index) => publish(n, index + 1, { auto: automation(2) })))
  assert.equal(winners(results).length, 1)
  for (const result of results.filter((r) => r.error)) assert.match(result.error, /sdc_workflow_versions_current/)
  assert.equal(await service(`select count(*) from public.sdc_workflow_versions where automation_id='${automation(2)}'`), '1')

  // publish.ts: supersede the current version, then insert the next one.
  const next = async (n, number) => {
    await service(`update public.sdc_workflow_versions set status='superseded' where automation_id='${automation(1)}' and status='published'`)
    await service(publish(n, number))
  }
  await next(2, 2)
  await seedEvent(1)
  assert.equal(await service(queueRun(1, { auto: automation(1), ver: version(2) })), run(1))
  await next(3, 3)
  // The run keeps executing version 2 (runtime.ts reads its version by id within the account): superseded, not
  // retired, so it continues; the same lookup from another account finds nothing.
  const bound = (account = A) => service(`select v.id || '|' || v.status from public.sdc_workflow_runs r
    join public.sdc_workflow_versions v on v.id = r.version_id and v.account_id = '${account}' where r.id = '${run(1)}'`)
  assert.equal(await bound(), `${version(2)}|superseded`)
  assert.equal(await bound(B), '')
  // A run cannot be bound to a version that does not exist.
  await seedEvent(2)
  assert.match(await refused(service(queueRun(2, { auto: automation(1), ver: version(99), contactId: contact(2) }))), /sdc_workflow_runs_version_id_fkey/)
  // Retiring the workflow (publish.ts) retires every version a run can still be bound to: the runtime then cancels.
  assert.equal((await service(`update public.sdc_workflow_versions set status='retired', retired_at=now()
    where account_id='${A}' and automation_id='${automation(1)}' and status in ('published','superseded') returning id`)).split('\n').length, 3)
  assert.equal(await bound(), `${version(2)}|retired`)
})

test('workflow runs: claims are compare-and-set on fence; an expired lease is taken over and the old worker is fenced out', { skip }, async () => {
  await seedWorkflow(3)
  await seedEvent(30)
  await service(queueRun(30, { auto: automation(3), ver: version(30) }))
  assert.equal(await due(30), run(30))
  // Eight workers claim the same due run at once: one wins, the others update nothing.
  const results = await race(Array.from({ length: 8 }, (_, index) => claim(30, `worker-${index}`, 0, 'queued')))
  assert.deepEqual(results.filter((r) => r.error), [])
  assert.equal(winners(results).length, 1)
  assert.match(winners(results)[0].out, /^worker-\d$/)
  assert.equal(await service(persist(30, 1, "cursor='n2', steps_executed=1, lease_expires_at=now() + interval '2 minutes'")), run(30))
  // A live lease is not stale; once it lapses (simulated: the worker stalled past it) the run is stale.
  assert.equal(await stale(30), '')
  await sql(`update public.sdc_workflow_runs set lease_expires_at = now() - interval '1 second' where id='${run(30)}'`)
  assert.equal(await stale(30), run(30))
  // Two maintenance passes take it over at once: one wins with the next fence.
  const takeover = await race(['maintainer-a', 'maintainer-b'].map((owner) => claim(30, owner, 1, 'running')))
  assert.equal(winners(takeover).length, 1)
  const second = winners(takeover)[0].out
  // The stalled first worker wakes: neither its next step nor its finish can write any more.
  assert.equal(await service(persist(30, 1, "cursor='n9', steps_executed=9")), '')
  assert.equal(await service(persist(30, 1, "status='completed', ended_at=now(), lease_owner=null, lease_expires_at=null")), '')
  assert.equal(await service(`select status || '|' || fence || '|' || lease_owner || '|' || cursor || '|' || steps_executed
    from public.sdc_workflow_runs where id='${run(30)}'`), `running|2|${second}|n2|1`)
  assert.equal(await service(persist(30, 2, "status='completed', ended_at=now(), lease_owner=null, lease_expires_at=null")), run(30))
  assert.equal(await service(claim(30, 'late-worker', 2, 'queued')), '')
  // An ambiguous send ("unknown") is never selected again, even with a lapsed lease and a past run time.
  await seedEvent(31)
  await service(queueRun(31, { auto: automation(3), ver: version(30), ev: 31, contactId: contact(2) }))
  await sql(`update public.sdc_workflow_runs set status='unknown', run_at=now() - interval '1 hour',
    lease_expires_at=now() - interval '1 hour' where id='${run(31)}'`)
  assert.equal(await due(31), '')
  assert.equal(await stale(31), '')
  // Step and message ceilings hold in the table.
  assert.match(await refused(service(`update public.sdc_workflow_runs set messages_sent=21 where id='${run(30)}'`)), /sdc_workflow_runs_messages_sent_check/)
  assert.match(await refused(service(`update public.sdc_workflow_runs set steps_executed=201 where id='${run(30)}'`)), /sdc_workflow_runs_steps_executed_check/)
})

test('workflow runs: one active run per workflow and contact, and one run per workflow and event', { skip }, async () => {
  await seedWorkflow(4)
  await seedWorkflow(5)
  for (let n = 40; n <= 47; n++) await seedEvent(n, contact(2))
  // Six events for the same contact arrive at once: one run is active, the others hit the active-run index.
  const runs = [40, 41, 42, 43, 44, 45]
  const results = await race(runs.map((n) => queueRun(n, { auto: automation(4), ver: version(40), contactId: contact(2) })))
  assert.equal(winners(results).length, 1)
  for (const result of results.filter((r) => r.error)) assert.match(result.error, /sdc_workflow_runs_one_active/)
  const active = runs.find((n) => winners(results)[0].out === run(n))
  // runtime.ts records each of the others as a skipped run of its own event.
  for (const n of runs.filter((n) => n !== active)) {
    assert.equal(await service(`${queueRun(n, { auto: automation(4), ver: version(40), contactId: contact(2), status: 'skipped' })}`), run(n))
  }
  // A replayed event never creates a second run of the same workflow, whatever its status.
  assert.match(await refused(service(queueRun(49, { auto: automation(4), ver: version(40), ev: active, contactId: contact(2), status: 'skipped' }))),
    /sdc_workflow_runs_event/)
  // Another workflow on the same contact and event is independent.
  assert.equal(await service(queueRun(50, { auto: automation(5), ver: version(50), ev: active, contactId: contact(2) })), run(50))
  // Waiting is active too; when the active run ends, the next event may start one.
  await sql(`update public.sdc_workflow_runs set status='waiting' where id='${run(active)}'`)
  assert.match(await refused(service(queueRun(46, { auto: automation(4), ver: version(40), contactId: contact(2) }))), /sdc_workflow_runs_one_active/)
  await sql(`update public.sdc_workflow_runs set status='completed', ended_at=now() where id='${run(active)}'`)
  assert.equal(await service(queueRun(46, { auto: automation(4), ver: version(40), contactId: contact(2) })), run(46))
})

test('Meta Flow definitions: one published definition per account and kind; concurrent publishes cannot both win', { skip }, async () => {
  const draft = (n, number, { account = A, flowId = `12345678${n}` } = {}) => `insert into public.sdc_meta_flow_definitions
    (id, account_id, flow_kind, version, meta_flow_id, status, cta, body_text)
    values ('${definition(n)}', '${account}', 'appointment_request', ${number}, '${flowId}', 'draft', 'Book', 'Request an appointment') returning id`
  for (const n of [1, 2, 3]) await service(draft(n, n))
  assert.equal(await service(draft(9, 1, { account: B })), definition(9))
  assert.match(await refused(service(draft(4, 1))), /sdc_meta_flow_definitions_number/)
  assert.match(await refused(service(draft(4, 4, { flowId: '0123' }))), /sdc_meta_flow_definitions_meta_flow_id_check/)
  // definitions.ts publishes a draft by compare-and-set from 'draft'.
  const publish = (n, account = A) => `update public.sdc_meta_flow_definitions set status='published', published_at=now()
    where id='${definition(n)}' and account_id='${account}' and status='draft' returning id`
  const results = await race([1, 2].map((n) => publish(n)))
  assert.equal(winners(results).length, 1)
  for (const result of results.filter((r) => r.error)) assert.match(result.error, /sdc_meta_flow_definitions_current/)
  const current = winners(results)[0].out
  assert.equal(await service(publish(current === definition(1) ? 1 : 2)), '')
  // Another account publishes its own; a definition cannot be published from another account.
  assert.equal(await service(publish(3, B)), '')
  assert.equal(await service(publish(9, B)), definition(9))
})

test('Meta Flow sessions: one session per token hash, absolute expiry, and compare-and-set status changes', { skip }, async () => {
  await service(`insert into public.sdc_meta_flow_definitions (id, account_id, flow_kind, version, meta_flow_id, status, cta, body_text)
    values ('${definition(5)}', '${A}', 'appointment_request', 5, '987654321', 'draft', 'Book', 'Request an appointment')`)
  const issue = (n, { token = `flow-token-${n}`, expires = "now() + interval '1 day'", hash = sha(token) } = {}) => `insert into
    public.sdc_meta_flow_sessions (id, account_id, definition_id, contact_id, token_hash, status, expires_at, request_key)
    values ('${session(n)}', '${A}', '${definition(5)}', '${contact(1)}', '${hash}', 'issued', ${expires}, 'flow-request-${n}') returning id`
  assert.equal(await service(issue(1)), session(1))
  // A token binds one session; a session always has an expiry; tokens are stored only as hashes.
  assert.match(await refused(service(issue(2, { token: 'flow-token-1' }))), /sdc_meta_flow_sessions_token_hash_key/)
  assert.match(await refused(service(issue(2, { expires: 'null' }))), /null value in column "expires_at"/)
  assert.match(await refused(service(issue(2, { hash: 'flow-token-2' }))), /sdc_meta_flow_sessions_token_hash_check/)
  assert.equal(await sql(`select count(*) from information_schema.columns where table_schema='public'
    and table_name like 'sdc\\_meta\\_flow\\_%' and column_name like '%token%' and column_name <> 'token_hash'`), '0')
  // Expiry is an absolute instant: expired or live identically in every session time zone, and read back exactly.
  const past = new Date(Date.now() - 60_000).toISOString()
  const future = new Date(Date.now() + 60_000).toISOString()
  await service(issue(3, { expires: `'${past}'` }))
  await service(issue(4, { expires: `'${future}'` }))
  for (const zone of ['UTC', 'Asia/Kolkata', 'America/Los_Angeles']) {
    assert.equal(await service(`set time zone '${zone}'; select string_agg((expires_at <= now())::text, ',' order by id)
      from public.sdc_meta_flow_sessions where id in ('${session(3)}', '${session(4)}')`), 'true,false', zone)
  }
  assert.equal(Number(await service(`select extract(epoch from expires_at) * 1000 from public.sdc_meta_flow_sessions where id='${session(3)}'`)), Date.parse(past))
  // endpoint.ts: six identical submits at once record one submission.
  const submit = `update public.sdc_meta_flow_sessions set status='submitted', screen='SUCCESS', seq=1, submitted_at=now(),
    submission_ref='${sha('submission').slice(0, 32)}', updated_at=now() where id='${session(4)}' and status in ('issued','active') returning id`
  const results = await race(Array.from({ length: 6 }, () => submit))
  assert.deepEqual(results.filter((r) => r.error), [])
  assert.equal(winners(results).length, 1)
  // A late exchange cannot reopen it, and the send retry reissues only a failed session.
  assert.equal(await service(`update public.sdc_meta_flow_sessions set status='active', screen='APPOINTMENT', seq=2
    where id='${session(4)}' and status in ('issued','active') returning id`), '')
  assert.equal(await service(`update public.sdc_meta_flow_sessions set status='issued', failure_code=null
    where id='${session(4)}' and status='failed' returning id`), '')
  // reply.ts: the completion reply moves a submitted session exactly once.
  const complete = `update public.sdc_meta_flow_sessions set status='completed', completed_at=now()
    where id='${session(4)}' and status='submitted' returning id`
  assert.equal(await service(complete), session(4))
  assert.equal(await service(complete), '')
  // definitions.ts: retiring the definition cancels its live sessions only.
  assert.deepEqual((await service(`update public.sdc_meta_flow_sessions set status='cancelled', failure_code='definition_retired'
    where account_id='${A}' and definition_id='${definition(5)}' and status in ('issued','active') returning id`)).split('\n').sort(), [session(1), session(3)])
  assert.equal(await service(`select status from public.sdc_meta_flow_sessions where id='${session(4)}'`), 'completed')
  assert.match(await refused(service(`update public.sdc_meta_flow_sessions set seq=201 where id='${session(1)}'`)), /sdc_meta_flow_sessions_seq_check/)
})

test('Meta Flow responses: a replayed request is recorded once and no form values are stored', { skip }, async () => {
  await service(`insert into public.sdc_meta_flow_definitions (id, account_id, flow_kind, version, meta_flow_id, status, cta, body_text)
    values ('${definition(6)}', '${A}', 'appointment_request', 6, '987654322', 'draft', 'Book', 'Request an appointment');
    insert into public.sdc_meta_flow_sessions (id, account_id, definition_id, contact_id, token_hash, status, expires_at, request_key)
    values ('${session(6)}', '${A}', '${definition(6)}', '${contact(1)}', '${sha('flow-token-6')}', 'active', now() + interval '1 day', 'flow-request-6')`)
  const digest = sha('{"action":"data_exchange","data":{"date":"synthetic"},"screen":"APPOINTMENT"}')
  const values = (kind) => `('${A}', '${session(6)}', '${kind}', ${kind === 'data_exchange' ? "'data_exchange'" : 'null'}, 'APPOINTMENT', '${digest}', 'answered')`
  const insert = (kind = 'data_exchange') => `insert into public.sdc_meta_flow_responses (account_id, session_id, kind, action, screen, request_digest, outcome)
    values ${values(kind)}`
  // endpoint.ts and reply.ts upsert with ignoreDuplicates on the replay key: six concurrent copies keep one row.
  const results = await race(Array.from({ length: 6 }, () => `${insert()} on conflict (session_id, kind, request_digest) do nothing returning id`))
  assert.deepEqual(results.filter((r) => r.error), [])
  assert.equal(winners(results).length, 1)
  assert.match(await refused(service(insert())), /sdc_meta_flow_responses_replay/)
  // The same digest under another kind is a different response.
  await service(insert('error_notification'))
  assert.equal(await service(`select count(*) from public.sdc_meta_flow_responses where session_id='${session(6)}'`), '2')
  assert.match(await refused(service(`insert into public.sdc_meta_flow_responses (account_id, session_id, kind, request_digest, outcome)
    values ('${A}', '${session(6)}', 'nfm_reply', 'raw-request', 'answered')`)), /sdc_meta_flow_responses_request_digest_check/)
  // Only actions, screens, outcome codes and digests are kept: there is no column for submitted values.
  assert.equal(await sql(`select string_agg(column_name, ',' order by ordinal_position) from information_schema.columns
    where table_schema='public' and table_name='sdc_meta_flow_responses'`), 'id,account_id,session_id,kind,action,screen,request_digest,outcome,code,created_at')
})

test('sdc_008 tables: closed to the anonymous and signed-in API roles, with row security as a second barrier', { skip }, async () => {
  for (const table of TABLES) {
    for (const role of ['anon', 'authenticated']) {
      assert.equal(await sql(`select has_table_privilege('${role}', 'public.${table}', 'select,insert,update,delete,truncate,references,trigger')`), 'f', `${role} on ${table}`)
    }
    for (const privilege of ['select', 'insert', 'update', 'delete']) {
      assert.equal(await sql(`select has_table_privilege('service_role', 'public.${table}', '${privilege}')`), 't', `service_role ${privilege} on ${table}`)
    }
    assert.equal(await sql(`select relrowsecurity from pg_class where oid = 'public.${table}'::regclass`), 't', `RLS on ${table}`)
  }
  assert.equal(await sql(`select count(*) from pg_policies where schemaname='public' and tablename in (${TABLES.map((t) => `'${t}'`).join(',')})`), '0')
  assert.match(await refused(sql(`set role authenticated; select count(*) from public.sdc_meta_flow_sessions`)), /permission denied/)
  assert.match(await refused(sql(`set role anon; insert into public.sdc_workflow_events (account_id, event_key, source, trigger_type, occurred_at)
    values ('${A}', 'anon:attempt-1', 'inbound', 'new_message_received', now())`)), /permission denied/)
  assert.match(await refused(sql(`set role authenticated; update public.sdc_workflow_runs set status='cancelled'`)), /permission denied/)
  // Even a mistaken grant would expose no row: row security has no policy for the API roles.
  assert.equal(await service(`select (select count(*) > 0 from public.sdc_meta_flow_sessions) and (select count(*) > 0 from public.sdc_workflow_runs)`), 't')
  assert.equal(await sql(`begin; grant select on public.sdc_meta_flow_sessions, public.sdc_workflow_runs to authenticated;
    set local role authenticated; select (select count(*) from public.sdc_meta_flow_sessions) || ',' || (select count(*) from public.sdc_workflow_runs);
    rollback;`), '0,0')
})
