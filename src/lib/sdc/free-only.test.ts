// KareOps Connect (SDC Phase 6A): free-only messaging.
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import { readFileSync } from 'node:fs';
import path from 'node:path';

import {
  FREE_WINDOW_MS,
  assertFreeOnlySend,
  assertFreeServiceWindow,
  freeOnlyMode,
  freeOnlyRefusal,
  freeWindowState,
} from './free-only';
import { KareOpsPolicyError } from './policy';
import { sendInteractiveButtons, sendReactionMessage, sendTextMessage } from '@/lib/whatsapp/meta-api';

const FREE = { KAREOPS_PAID_MESSAGING: '' };
const PAID = { KAREOPS_PAID_MESSAGING: 'enabled' };

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('free-only mode switch', () => {
  it('is on unless paid messaging is explicitly enabled', () => {
    expect(freeOnlyMode({})).toBe(true);
    expect(freeOnlyMode({ KAREOPS_PAID_MESSAGING: 'true' })).toBe(true);
    expect(freeOnlyMode({ KAREOPS_PAID_MESSAGING: 'on' })).toBe(true);
    expect(freeOnlyMode(PAID)).toBe(false);
  });
});

describe('freeOnlyRefusal', () => {
  it('allows text only', () => {
    expect(freeOnlyRefusal({ messageType: 'text' }, FREE)).toBeNull();
    expect(freeOnlyRefusal({ messageType: 'template' }, FREE)?.code).toBe('paid_message_blocked');
    for (const kind of ['image', 'video', 'document', 'audio', 'interactive', 'reaction']) {
      expect(freeOnlyRefusal({ messageType: kind }, FREE)?.code).toBe('free_only_text_required');
    }
  });
  it('is inactive when paid messaging is enabled', () => {
    expect(freeOnlyRefusal({ messageType: 'template' }, PAID)).toBeNull();
  });
});

describe('Meta chokepoint', () => {
  it('passes text, read receipts and typing indicators', () => {
    expect(() => assertFreeOnlySend({ messaging_product: 'whatsapp', to: '91', type: 'text', text: { body: 'x' } }, FREE)).not.toThrow();
    expect(() => assertFreeOnlySend({ messaging_product: 'whatsapp', status: 'read', message_id: 'wamid' }, FREE)).not.toThrow();
    expect(() => assertFreeOnlySend({ messaging_product: 'whatsapp', status: 'read', message_id: 'wamid', typing_indicator: { type: 'text' } }, FREE)).not.toThrow();
  });
  it('refuses templates (any category), media, interactive and reactions', () => {
    for (const type of ['template', 'image', 'document', 'interactive', 'reaction']) {
      expect(() => assertFreeOnlySend({ to: '91', type }, FREE)).toThrow(KareOpsPolicyError);
    }
    // A read receipt shape that also names a recipient is not a receipt.
    expect(() => assertFreeOnlySend({ status: 'read', to: '91', type: 'template' }, FREE)).toThrow(KareOpsPolicyError);
  });
  it('blocks a real send helper before fetch is called', async () => {
    vi.stubEnv('KAREOPS_PAID_MESSAGING', '');
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    await expect(
      sendInteractiveButtons({ phoneNumberId: 'pn', accessToken: 't', to: '919800000001', bodyText: 'Pick', buttons: [{ id: 'a', title: 'A' }] } as Parameters<typeof sendInteractiveButtons>[0]),
    ).rejects.toMatchObject({ code: 'free_only_text_required' });
    await expect(
      sendReactionMessage({ phoneNumberId: 'pn', accessToken: 't', to: '919800000001', targetMessageId: 'wamid.x', emoji: '👍' } as Parameters<typeof sendReactionMessage>[0]),
    ).rejects.toMatchObject({ code: 'free_only_text_required' });
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it('lets text through to fetch', async () => {
    vi.stubEnv('KAREOPS_PAID_MESSAGING', '');
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ messages: [{ id: 'wamid.t' }] }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    await expect(sendTextMessage({ phoneNumberId: 'pn', accessToken: 't', to: '919800000001', text: 'Hi' })).resolves.toMatchObject({ messageId: 'wamid.t' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe('free service window', () => {
  const now = Date.parse('2026-12-18T12:00:00Z');
  it('is open for 23 hours after the last inbound message', () => {
    expect(freeWindowState(new Date(now - FREE_WINDOW_MS + 60_000).toISOString(), now).open).toBe(true);
    expect(freeWindowState(new Date(now - FREE_WINDOW_MS).toISOString(), now).open).toBe(false);
    expect(freeWindowState(new Date(now - 23.5 * 3600_000).toISOString(), now).open).toBe(false);
    expect(freeWindowState(null, now)).toEqual({ open: false, lastInboundAt: null, expiresAt: null });
    expect(freeWindowState('not a date', now).open).toBe(false);
  });
  it('does not trust an inbound time in the future', () => {
    expect(freeWindowState(new Date(now + 60 * 60_000).toISOString(), now).open).toBe(false);
  });

  const dbWith = (result: { data: unknown; error: unknown }, calls: string[] = []) =>
    ({
      from(table: string) {
        calls.push(table);
        const builder: Record<string, unknown> = {
          select: () => builder,
          eq: (column: string, value: unknown) => {
            calls.push(`${column}=${String(value)}`);
            return builder;
          },
          order: () => builder,
          limit: () => builder,
          maybeSingle: async () => result,
        };
        return builder;
      },
    }) as unknown as SupabaseClient;

  it('reads the newest customer message of the conversation', async () => {
    const calls: string[] = [];
    await expect(
      assertFreeServiceWindow(dbWith({ data: { created_at: new Date(now - 3600_000).toISOString() }, error: null }, calls), 'cv-1', { env: FREE, now }),
    ).resolves.toBeUndefined();
    expect(calls).toEqual(['messages', 'conversation_id=cv-1', 'sender_type=customer']);
  });
  it('refuses when the window is closed or cannot be read (fails closed)', async () => {
    await expect(assertFreeServiceWindow(dbWith({ data: null, error: null }), 'cv-1', { env: FREE, now })).rejects.toMatchObject({ code: 'service_window_closed' });
    await expect(
      assertFreeServiceWindow(dbWith({ data: { created_at: new Date(now - 23 * 3600_000 - 1).toISOString() }, error: null }), 'cv-1', { env: FREE, now }),
    ).rejects.toMatchObject({ code: 'service_window_closed' });
    await expect(assertFreeServiceWindow(dbWith({ data: null, error: { code: 'XX' } }), 'cv-1', { env: FREE, now })).rejects.toMatchObject({ code: 'service_window_unverified' });
  });
  it('makes no query when paid messaging is enabled', async () => {
    const calls: string[] = [];
    await assertFreeServiceWindow(dbWith({ data: null, error: null }, calls), 'cv-1', { env: PAID, now });
    expect(calls).toEqual([]);
  });
});

describe('wiring', () => {
  const read = (file: string) => readFileSync(path.join(process.cwd(), file), 'utf8');
  it('every send path goes through a free-only check', () => {
    const meta = read('src/lib/whatsapp/meta-api.ts');
    const post = meta.slice(meta.indexOf('async function postToMessagesEndpoint'), meta.indexOf('interface PostMessageArgs'));
    expect(post.indexOf('assertFreeOnlySend(body)')).toBeGreaterThan(0);
    expect(post.indexOf('assertFreeOnlySend(body)')).toBeLessThan(post.indexOf('await fetch('));
    const core = read('src/lib/whatsapp/send-message.ts');
    expect(core).toMatch(/if \(messageType === 'text' \|\| \(hostedSender && messageType !== 'template'\)\) \{\s+await assertFreeServiceWindow\(db, conversationId, \{ simulate: simulated \}\);/);
    expect(post).toMatch(/await verifySandboxSender\(approved, accessToken\)/);
    expect(core.indexOf('await assertFreeServiceWindow(db, conversationId,')).toBeLessThan(core.indexOf('const attempt = async'));
    expect(read('src/lib/sdc/policy.ts')).toMatch(/freeOnlyRefusal\(message\) \?\?/);
    expect(read('src/lib/whatsapp/broadcast-core.ts')).toMatch(/freeOnlyRefusal\(\{ messageType: 'template' \}\)/);
    expect(read('src/app/api/v1/messages/route.ts')).toMatch(/freeOnlyRefusal\(\{ messageType: type \}\)/);
  });
  it('the inbound webhook announces the window without content', () => {
    const route = read('src/app/api/whatsapp/webhook/route.ts');
    const at = route.indexOf("'sdc.contact.inbound'");
    expect(at).toBeGreaterThan(0);
    const payload = route.slice(at, route.indexOf('})', at));
    expect(payload).toContain('contact_id');
    expect(payload).toContain('inbound_at');
    expect(payload).not.toMatch(/text|content|phone|name/);
  });
});
