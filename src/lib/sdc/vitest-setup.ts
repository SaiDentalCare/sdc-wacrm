// KareOps Connect — test setup (vitest.config.ts → setupFiles).
//
// Production guards read sdc_account_policies / sdc_contact_consent and
// fail CLOSED when they cannot. Upstream test suites mock Supabase without
// those tables and assert upstream behaviour (media, AI and marketing on),
// so for them the guards are replaced by upstream-equivalent stubs here.
// The pure helpers stay real. src/lib/sdc/*.test.ts re-enable the guards
// per test (vi.mocked(...).mockRejectedValueOnce / mockResolvedValueOnce)
// to prove every send path is actually wired to them.
import { beforeEach, vi } from 'vitest';

import { resetDashboardSendGuard } from './dashboard-send';

// The dashboard double-send guard is module state; tests that send the
// same body twice must each start clean.
beforeEach(() => resetDashboardSendGuard());

const UPSTREAM = { marketingEnabled: true, outboundMediaEnabled: true, externalAiEnabled: true };

vi.mock('@/lib/sdc/policy', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/sdc/policy')>();
  return {
    ...actual,
    getKareOpsPolicy: vi.fn(async () => UPSTREAM),
    isFeatureEnabled: vi.fn(async () => true),
    assertFeatureEnabled: vi.fn(async () => undefined),
    assertMessageAllowed: vi.fn(async () => undefined),
  };
});

vi.mock('@/lib/sdc/consent', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/sdc/consent')>();
  return {
    ...actual,
    assertContactCanReceive: vi.fn(async () => undefined),
    optedOutContactIds: vi.fn(async () => new Set<string>()),
    optedOutPhoneDigits: vi.fn(async () => new Set<string>()),
    applyInboundConsentKeyword: vi.fn(async () => null),
  };
});
