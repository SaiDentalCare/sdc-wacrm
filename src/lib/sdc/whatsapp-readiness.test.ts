// KareOps Connect — connection readiness: credentials, registration, WABA
// subscription and webhook routing are reported separately and read-only.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { readinessRows } from '@/lib/sdc/whatsapp-readiness';
import { getPhoneRegistration } from '@/lib/whatsapp/meta-api';
import { GET as verifyRegistration } from '@/app/api/whatsapp/config/verify-registration/route';

const session = vi.hoisted(() => ({ config: null as Record<string, unknown> | null, writes: 0 }));
vi.mock('@/lib/auth/session-user', () => ({
  getSessionUser: async () => ({
    ok: true,
    user: { id: 'user-1' },
    supabase: {
      from: () => {
        const b: Record<string, unknown> = {
          select: () => b,
          eq: () => b,
          update: () => { session.writes++; return b; },
          maybeSingle: async () => ({ data: session.config, error: null }),
        };
        return b;
      },
    },
  }),
  resolveProfileAccountId: async () => 'acct-1',
}));
vi.mock('@/lib/whatsapp/encryption', () => ({ decrypt: (v: string) => v, encrypt: (v: string) => v, isLegacyFormat: () => false }));

const HERE = 'https://connect.example.test/api/whatsapp/webhook';
type Reply = { status?: number; body: unknown };
let replies: Record<string, Reply> = {};
const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
  expect(init?.method ?? 'GET').toBe('GET');
  const u = String(url);
  const key = Object.keys(replies).find((k) => u.includes(k));
  const r = key ? replies[key] : { status: 400, body: { error: { message: 'unknown field' } } };
  return new Response(JSON.stringify(r.body), { status: r.status ?? 200 });
});

beforeEach(() => {
  session.writes = 0;
  session.config = { phone_number_id: '111', waba_id: '222', access_token: 't', registered_at: null };
  replies = {
    'fields=id,display_phone_number': { body: { id: '111', display_phone_number: '+91 90000 00000', verified_name: 'KareOps' } },
    'fields=platform_type,status': { body: { platform_type: 'CLOUD_API', status: 'CONNECTED' } },
    'fields=is_on_biz_app': { body: { is_on_biz_app: true } },
    'fields=webhook_configuration': { body: { webhook_configuration: { application: 'https://dev.kareops.test/api/whatsapp/webhook' } } },
    '/222/subscribed_apps': { body: { data: [{ whatsapp_business_api_data: { id: 'kareops-app' } }] } },
  };
  vi.stubGlobal('fetch', fetchMock);
  vi.stubEnv('META_APP_ID', 'kareops-app');
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('verify-registration with an existing coexistence number', () => {
  it('reports Meta registration and app match without marking the number live or writing anything', async () => {
    const body = await (await verifyRegistration()).json();
    expect(body.checks).toMatchObject({
      phone_metadata_ok: true,
      registered_on_meta: true,
      waba_has_any_app: true,
      waba_app_id_match: true,
      waba_subscribed_to_app: true,
      locally_marked_registered: false,
    });
    // No /register and no signed inbound here yet: still not "live".
    expect(body.live).toBe(false);
    expect(body.meta_registration).toMatchObject({ platform_type: 'CLOUD_API', is_on_biz_app: true });
    expect(session.writes).toBe(0);
  });

  it('a WABA subscribed only to another app is not "this app"', async () => {
    vi.stubEnv('META_APP_ID', 'sdc-app');
    const body = await (await verifyRegistration()).json();
    expect(body.checks).toMatchObject({ waba_has_any_app: true, waba_app_id_match: false, waba_subscribed_to_app: false });
    expect(body.errors.join(' ')).toMatch(/different Meta app/);
  });

  it('an empty subscription list and an unregistered number are reported as such', async () => {
    replies['/222/subscribed_apps'] = { body: { data: [] } };
    replies['fields=platform_type,status'] = { body: { platform_type: 'NOT_APPLICABLE', status: 'CONNECTED' } };
    const body = await (await verifyRegistration()).json();
    expect(body.checks).toMatchObject({ waba_has_any_app: false, waba_subscribed_to_app: false, registered_on_meta: false });
  });
});

describe('getPhoneRegistration', () => {
  it('is GET-only and a field Meta rejects leaves only that fact unknown', async () => {
    delete replies['fields=webhook_configuration'];
    const info = await getPhoneRegistration({ phoneNumberId: '111', accessToken: 't' });
    expect(info).toEqual({ platform_type: 'CLOUD_API', status: 'CONNECTED', is_on_biz_app: true, webhook_configuration: null });
  });
});

describe('readinessRows', () => {
  const probe = (checks: Record<string, boolean | null>, hook: Record<string, string> | null = null) => ({
    checks,
    meta_registration: { platform_type: checks.registered_on_meta ? 'CLOUD_API' : 'NOT_APPLICABLE', status: 'CONNECTED', is_on_biz_app: true, webhook_configuration: hook },
  });
  const tones = (rows: ReturnType<typeof readinessRows>) => Object.fromEntries(rows.map((r) => [r.key, r.tone]));

  it('keeps the four facts separate', () => {
    const rows = readinessRows(
      probe({ phone_metadata_ok: true, registered_on_meta: true, waba_app_id_match: true, waba_has_any_app: true, locally_marked_registered: false }, { application: `${HERE}/` }),
      HERE,
    );
    expect(tones(rows)).toEqual({ credentials: 'ok', registration: 'ok', subscription: 'ok', webhook: 'ok' });
    expect(rows[1].detail).toMatch(/coexistence/);
    expect(rows[3].detail).toMatch(/No signed inbound event/);
  });

  it('valid credentials never imply registration, subscription or routing', () => {
    const rows = readinessRows(
      probe({ phone_metadata_ok: true, registered_on_meta: null, waba_app_id_match: null, waba_has_any_app: false }, { application: 'https://dev.kareops.test/api/whatsapp/webhook?x=1', phone_number: 'https://other.test/hook' }),
      HERE,
    );
    expect(tones(rows)).toEqual({ credentials: 'ok', registration: 'unknown', subscription: 'warn', webhook: 'warn' });
    // The per-number override wins over the app callback; query strings are not shown.
    expect(rows[3].detail).toContain('https://other.test/hook');
    expect(rows[3].detail).not.toContain('x=1');
  });
});
