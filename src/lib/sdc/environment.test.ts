import { expect, it } from 'vitest';
import { assertSdcEnvironment } from './environment';
import { assertManualTestingSend, automatedMessagingEnabled } from './testing-mode';
import { freeOnlyMode } from './free-only';

it('requires a separate test project and recipient-restricted Auth SMTP', () => {
  const production = 'https://production-test.supabase.co';
  const development = 'https://development-test.supabase.co';
  const env = {
    SDC_ENV: 'local', NODE_ENV: 'development', SDC_SUPABASE_PRODUCTION_URL: production,
    SDC_SUPABASE_DEVELOPMENT_URL: development, NEXT_PUBLIC_SUPABASE_URL: development,
    NEXT_PUBLIC_SUPABASE_ANON_KEY: 'dummy', SUPABASE_SERVICE_ROLE_KEY: 'dummy',
    SDC_SUPABASE_TEST_MAIL_ENFORCED: 'true',
  };
  expect(() => assertSdcEnvironment(env)).not.toThrow();
  expect(() => assertSdcEnvironment({ ...env, NEXT_PUBLIC_SUPABASE_URL: production })).toThrow();
  expect(() => assertSdcEnvironment({ ...env, SDC_SUPABASE_TEST_MAIL_ENFORCED: 'false' })).toThrow();
  const hosted = { ...env, SDC_ENV: 'development', NODE_ENV: 'production', NEXT_PUBLIC_SITE_URL: 'https://dev-connect.saidentalcare.in' };
  expect(() => assertSdcEnvironment(hosted)).not.toThrow();
  expect(() => assertSdcEnvironment({ ...hosted, NEXT_PUBLIC_SITE_URL: 'https://connect.saidentalcare.in' })).toThrow(/canonical HTTPS/);
  expect(() => assertSdcEnvironment({ ...hosted, NEXT_PUBLIC_SUPABASE_URL: production })).toThrow();
  expect(() => assertSdcEnvironment({ ...hosted, SDC_ENV: 'local' })).toThrow();
  expect(() => assertSdcEnvironment({ ...hosted, SDC_ENV: 'production', NEXT_PUBLIC_SUPABASE_URL: production,
    NEXT_PUBLIC_SITE_URL: 'https://connect.saidentalcare.in' })).not.toThrow();
});

it('enforces test recipients and keeps automation and paid messaging off', () => {
  const env = {
    SDC_ENV: 'development', SDC_MESSAGING_ENABLED: 'true', KAREOPS_TEST_RECIPIENTS: '+919000000001', KAREOPS_MANUAL_TESTING: 'off',
    KAREOPS_AUTOMATED_MESSAGING: 'enabled', KAREOPS_PAID_MESSAGING: 'enabled',
  };
  expect(() => assertManualTestingSend({ type: 'text', to: '919000000001' }, env)).not.toThrow();
  expect(() => assertManualTestingSend({ type: 'text', to: '919000000001' }, { ...env, SDC_MESSAGING_ENABLED: undefined })).toThrow(/disabled/);
  expect(() => assertManualTestingSend({ type: 'text', to: '919000000001' }, { ...env, NODE_ENV: 'production' })).toThrow(/explicit Meta test sender/);
  expect(() => assertManualTestingSend({ type: 'text', to: '919000000001' }, { ...env, SDC_ENV: 'production', NODE_ENV: 'production' })).toThrow(/inbound-only/);
  expect(() => assertManualTestingSend({ type: 'text', to: '919000000002' }, env)).toThrow();
  expect(() => assertManualTestingSend({ status: 'read' }, env)).toThrow();
  expect(automatedMessagingEnabled(env)).toBe(false);
  expect(freeOnlyMode(env)).toBe(true);
});
