// KareOps Connect (SDC Phase 9E): POST /api/v1/workflow-events — strict, idempotent Dental event intake.
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { SDC_DEFAULTS, SDC_UNIQUES, fakeSupabase } from '@/lib/sdc/test-support/fake-supabase';

const ACC = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const CONTACT = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const mocks = vi.hoisted(() => ({ db: null as unknown }));

vi.mock('@/lib/auth/api-context', () => ({
  requireApiKey: vi.fn(async () => ({ supabase: mocks.db, accountId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' })),
}));

import { POST } from './route';

const ENV = { SDC_ENV: 'development', NODE_ENV: 'production', SDC_WHATSAPP_ACCEPTANCE: 'simulation', SDC_WORKFLOW_AUTOMATION: 'enabled' };
const body = (over: Record<string, unknown> = {}) => ({
  event_id: 'appt-0001:booked', event: 'appointment.booked', contact_id: CONTACT, occurred_at: new Date().toISOString(),
  appointment_ref: 'a'.repeat(32), ...over,
});
const post = (value: unknown) => POST(new Request('http://localhost/api/v1/workflow-events', { method: 'POST', body: JSON.stringify(value) }));

let tables: Record<string, Record<string, unknown>[]>;
beforeEach(() => {
  for (const [key, value] of Object.entries(ENV)) vi.stubEnv(key, value);
  const fake = fakeSupabase({
    contacts: [{ id: CONTACT, account_id: ACC }], conversations: [], automations: [], sdc_workflow_versions: [],
    sdc_workflow_controls: [], sdc_workflow_events: [], sdc_workflow_runs: [],
  }, { uniques: SDC_UNIQUES, defaults: SDC_DEFAULTS });
  mocks.db = fake.db;
  tables = fake.tables;
});

describe('POST /api/v1/workflow-events', () => {
  it('is refused while workflow automation is off', async () => {
    vi.stubEnv('SDC_WORKFLOW_AUTOMATION', '');
    const res = await post(body());
    expect(res.status).toBe(409);
    expect((await res.json()).error.code).toBe('workflow_automation_off');
  });

  it('accepts only the allowlisted non-clinical fields and events', async () => {
    expect((await post(body({ diagnosis: 'x' }))).status).toBe(400);
    expect((await post(body({ event: 'appointment.reminder' }))).status).toBe(400);
    expect((await post(body({ appointment_ref: 'not-hex' }))).status).toBe(400);
    expect((await post(body({ contact_id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd' }))).status).toBe(404);
  });

  it('never backfills: stale or future events are refused', async () => {
    expect((await post(body({ occurred_at: new Date(Date.now() - 2 * 86_400_000).toISOString() }))).status).toBe(409);
    expect((await post(body({ occurred_at: new Date(Date.now() + 3_600_000).toISOString() }))).status).toBe(409);
  });

  it('records a matching event once and queues one delayed run', async () => {
    tables.automations.push({ id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', account_id: ACC, trigger_type: 'dental_event', is_active: true });
    tables.sdc_workflow_versions.push({ id: 'ffffffff-ffff-4fff-8fff-ffffffffffff', account_id: ACC, automation_id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', status: 'published',
      definition: { format: 1, trigger: { type: 'dental_event', event: 'appointment.booked', delay_minutes: 30 }, entry: null, nodes: {} } });
    const first = await post(body());
    expect(first.status).toBe(202);
    expect((await first.json()).data).toMatchObject({ status: 'accepted', queued: 1 });
    const again = await post(body());
    expect((await again.json()).data).toMatchObject({ queued: 0, skipped: [{ reason: 'duplicate_event' }] });
    expect(tables.sdc_workflow_events).toHaveLength(1);
    expect(tables.sdc_workflow_events[0]).toMatchObject({ event_key: 'dental:appt-0001:booked', facts: { dental_event: 'appointment.booked', appointment_ref: 'a'.repeat(32) } });
    expect(tables.sdc_workflow_runs.map(r => r.status)).toEqual(['queued']);
  });

  it('reports a paused account', async () => {
    tables.sdc_workflow_controls.push({ account_id: ACC, paused: true });
    const res = await post(body());
    expect(res.status).toBe(409);
    expect((await res.json()).error.code).toBe('workflow_paused');
  });
});
