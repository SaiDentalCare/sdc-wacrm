// Proves every outbound path is wired to the KareOps Connect guards.
// The guards themselves are stubbed permissive by vitest-setup.ts; each
// test here makes one refuse and checks that nothing reaches Meta.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';

import { assertContactCanReceive, optedOutPhoneDigits } from '@/lib/sdc/consent';
import { assertFeatureEnabled, assertMessageAllowed, getKareOpsPolicy, KareOpsPolicyError, RESTRICTED_POLICY } from '@/lib/sdc/policy';
import { sendMediaMessage, sendTemplateMessage, sendTextMessage } from '@/lib/whatsapp/meta-api';
import { sendMessageToConversation, SendMessageError } from '@/lib/whatsapp/send-message';
import { resolveEngineRecipient } from '@/lib/whatsapp/engine-send';
import { engineSendMedia } from '@/lib/flows/meta-send';
import { deliverBroadcast, type BroadcastPlan } from '@/lib/whatsapp/broadcast-core';
import { loadAiConfig, loadEmbeddingsKey } from '@/lib/ai/config';
import { isFeatureEnabled } from '@/lib/sdc/policy';

vi.mock('@/lib/whatsapp/meta-api', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  sendTextMessage: vi.fn(async () => ({ messageId: 'wamid.text' })),
  sendTemplateMessage: vi.fn(async () => ({ messageId: 'wamid.tpl' })),
  sendMediaMessage: vi.fn(async () => ({ messageId: 'wamid.media' })),
}));
vi.mock('@/lib/whatsapp/encryption', () => ({ decrypt: (v: string) => v, encrypt: (v: string) => v, isLegacyFormat: () => false }));
vi.mock('@/lib/whatsapp/conversation-scope', () => ({ assertConversationInAccount: vi.fn(async () => undefined) }));

const updates: Record<string, unknown>[] = [];
function db(): SupabaseClient {
  return {
    from(table: string) {
      const builder: Record<string, unknown> = {
        select: () => builder,
        eq: () => builder,
        in: () => builder,
        update: (row: Record<string, unknown>) => {
          updates.push({ table, ...row });
          return builder;
        },
        insert: () => builder,
        maybeSingle: async () =>
          table === 'contacts' ? { data: { id: 'ct-1', phone: '919800000001', wa_user_id: null }, error: null } : { data: null, error: null },
        single: async () => {
          if (table === 'conversations') return { data: { id: 'cv-1', contact: { id: 'ct-1', phone: '919800000001' } }, error: null };
          if (table === 'whatsapp_config') return { data: { id: 'cfg', phone_number_id: 'pn', access_token: 't' }, error: null };
          return { data: { id: 'msg-1' }, error: null };
        },
        then: (resolve: (r: { data: unknown[]; error: null }) => unknown) => resolve({ data: [], error: null }),
      };
      return builder;
    },
    rpc: async () => ({ data: null, error: null }),
  } as unknown as SupabaseClient;
}
vi.mock('@/lib/flows/admin-client', () => ({ supabaseAdmin: () => db() }));

const optedOut = () => new KareOpsPolicyError('contact_opted_out', 'opted out');

beforeEach(() => {
  updates.length = 0;
});

describe('manual and API sends (send-message core)', () => {
  it('refuses an opted-out contact before Meta', async () => {
    vi.mocked(assertContactCanReceive).mockRejectedValueOnce(optedOut());
    const err = await sendMessageToConversation(db(), 'acct', { conversationId: 'cv-1', messageType: 'text', contentText: 'hi' }).catch((e) => e);
    expect(err).toBeInstanceOf(SendMessageError);
    expect(err).toMatchObject({ code: 'contact_opted_out', status: 403 });
    expect(sendTextMessage).not.toHaveBeenCalled();
  });

  it('refuses media when the clinic policy forbids it', async () => {
    vi.mocked(assertMessageAllowed).mockRejectedValueOnce(new KareOpsPolicyError('outbound_media_disabled', 'no media'));
    const err = await sendMessageToConversation(db(), 'acct', {
      conversationId: 'cv-1',
      messageType: 'document',
      mediaUrl: 'https://x/y.pdf',
    }).catch((e) => e);
    expect(err).toMatchObject({ code: 'outbound_media_disabled' });
    expect(sendMediaMessage).not.toHaveBeenCalled();
  });
});

describe('automations, flows and AI auto-replies (engine recipient)', () => {
  it('refuses an opted-out contact', async () => {
    vi.mocked(assertContactCanReceive).mockRejectedValueOnce(optedOut());
    await expect(resolveEngineRecipient(db(), { accountId: 'acct', conversationId: 'cv-1', contactId: 'ct-1' })).rejects.toBeInstanceOf(
      KareOpsPolicyError,
    );
  });

  it('refuses flow media when the clinic policy forbids it', async () => {
    vi.mocked(assertFeatureEnabled).mockRejectedValueOnce(new KareOpsPolicyError('outbound_media_disabled', 'no media'));
    await expect(
      engineSendMedia({ accountId: 'acct', userId: 'u', conversationId: 'cv-1', contactId: 'ct-1', kind: 'image', link: 'https://x/y.jpg' }),
    ).rejects.toBeInstanceOf(KareOpsPolicyError);
    expect(sendMediaMessage).not.toHaveBeenCalled();
  });
});

describe('broadcast delivery (API broadcasts and resume)', () => {
  const plan: BroadcastPlan = {
    broadcastId: 'b-1',
    accountId: 'acct',
    templateName: 't',
    templateLanguage: 'en',
    phoneNumberId: 'pn',
    accessToken: 'tok',
    templateRow: null,
    planned: [
      { recipientRowId: 'r-1', phone: '919800000001', params: [] },
      { recipientRowId: 'r-2', phone: '919800000002', params: [] },
    ],
    rejected: 0,
  };

  it('sends nothing and records the reason when marketing is disabled', async () => {
    vi.mocked(getKareOpsPolicy).mockResolvedValueOnce(RESTRICTED_POLICY);
    await deliverBroadcast(db(), plan);
    expect(sendTemplateMessage).not.toHaveBeenCalled();
    expect(updates.filter((u) => u.table === 'broadcast_recipients' && u.status === 'failed')).toHaveLength(2);
  });

  it('skips opted-out recipients only', async () => {
    vi.mocked(optedOutPhoneDigits).mockResolvedValueOnce(new Set(['919800000002']));
    await deliverBroadcast(db(), { ...plan, templateRow: { category: 'Utility' } as BroadcastPlan['templateRow'] });
    expect(sendTemplateMessage).toHaveBeenCalledTimes(1);
    expect(vi.mocked(sendTemplateMessage).mock.calls[0][0]).toMatchObject({ to: '919800000001' });
  });
});

describe('external AI', () => {
  it('reports AI as not configured and embeddings as absent when disabled', async () => {
    vi.mocked(isFeatureEnabled).mockResolvedValueOnce(false).mockResolvedValueOnce(false);
    expect(await loadAiConfig(db(), 'acct')).toBeNull();
    expect(await loadEmbeddingsKey(db(), 'acct')).toEqual({ key: null, corrupt: false });
  });
});
