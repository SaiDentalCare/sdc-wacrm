import { describe, expect, it } from 'vitest';

import {
  assertExistingContactForSend,
  assertResolvedContact,
  parseContactIdField,
  assertPublicTemplateAllowed,
  placeholderCount,
  publicTemplateProblem,
  serializeTemplate,
} from './public-send-guards';
import type { MessageTemplate } from '@/types';

const CONTACT = '11111111-2222-4333-8444-555555555555';

function fakeDb(row: { id: string; phone: string } | null, error: unknown = null) {
  const calls: unknown[][] = [];
  const chain = {
    select: (...args: unknown[]) => (calls.push(['select', ...args]), chain),
    eq: (...args: unknown[]) => (calls.push(['eq', ...args]), chain),
    maybeSingle: async () => ({ data: row, error }),
  };
  return { db: { from: (table: string) => (calls.push(['from', table]), chain) } as never, calls };
}

describe('contact_id guard', () => {
  it('accepts an existing contact with the same number and scopes the read to the account', async () => {
    const { db, calls } = fakeDb({ id: CONTACT, phone: '919000000001' });
    await expect(assertExistingContactForSend(db, 'acct-1', CONTACT, '+91 90000 00001')).resolves.toBeUndefined();
    expect(calls).toContainEqual(['eq', 'account_id', 'acct-1']);
    expect(calls).toContainEqual(['eq', 'id', CONTACT]);
  });

  it('refuses a missing contact or a different number with contact_mismatch', async () => {
    await expect(assertExistingContactForSend(fakeDb(null).db, 'acct-1', CONTACT, '+919000000001')).rejects.toMatchObject({ code: 'contact_mismatch', status: 409 });
    await expect(assertExistingContactForSend(fakeDb({ id: CONTACT, phone: '919000000002' }).db, 'acct-1', CONTACT, '+919000000001')).rejects.toMatchObject({ code: 'contact_mismatch', status: 409 });
  });

  it('validates the field and the resolved contact', () => {
    expect(parseContactIdField(undefined)).toBeUndefined();
    expect(parseContactIdField(CONTACT.toUpperCase())).toBe(CONTACT);
    expect(() => parseContactIdField('not-a-uuid')).toThrow(/contact UUID/);
    expect(() => assertResolvedContact(CONTACT, { contactId: CONTACT, contactCreated: false })).not.toThrow();
    expect(() => assertResolvedContact(CONTACT, { contactId: CONTACT, contactCreated: true })).toThrow(/Nothing was sent/);
    expect(() => assertResolvedContact(CONTACT, { contactId: '22222222-2222-4333-8444-555555555555', contactCreated: false })).toThrow(/Nothing was sent/);
  });
});

describe('template projection', () => {
  const base = { id: 't1', user_id: 'u1', created_at: '2026-01-01', name: 'appt_update', category: 'Utility', language: 'en', status: 'APPROVED', body_text: 'Hi {{1}}, see you on {{2}}.' } as MessageTemplate;

  it('exposes category, status, parameter count and risky features, never ids or media', () => {
    const t = serializeTemplate({ ...base, header_type: 'image', header_media_url: 'https://x/y.png', sample_values: { body: ['A', 'B'] } });
    expect(t).toEqual({ name: 'appt_update', language: 'en', category: 'utility', status: 'APPROVED', header_type: 'image', header_has_variables: false, body_text: 'Hi {{1}}, see you on {{2}}.', body_param_count: 2, footer_text: null, has_dynamic_buttons: false, content_hash: expect.stringMatching(/^[a-f0-9]{64}$/) });
    expect(JSON.stringify(t)).not.toMatch(/x\/y\.png|t1|u1/);
  });

  it('flags text-header variables, dynamic URL buttons and named placeholders', () => {
    expect(serializeTemplate({ ...base, header_type: 'text', header_content: 'Hello {{1}}' }).header_has_variables).toBe(true);
    expect(serializeTemplate({ ...base, buttons: [{ type: 'URL', text: 'Open', url: 'https://x/{{1}}' }] }).has_dynamic_buttons).toBe(true);
    expect(serializeTemplate({ ...base, buttons: [{ type: 'QUICK_REPLY', text: 'OK' }] }).has_dynamic_buttons).toBe(false);
    expect(placeholderCount('Hi {{name}}')).toBe(-1);
    expect(placeholderCount('No variables')).toBe(0);
  });
});

describe('public API template eligibility (SDC Phase 4A)', () => {
  const base = { id: 't1', user_id: 'u1', created_at: '2026-01-01', name: 'appt_update', category: 'Utility', language: 'en', status: 'APPROVED', body_text: 'Hi {{1}}.' } as MessageTemplate;

  it('allows only synced, approved utility templates without a media header', () => {
    expect(publicTemplateProblem(base)).toBeNull();
    expect(publicTemplateProblem({ ...base, header_type: 'text', header_content: 'Hello' })).toBeNull();
    expect(publicTemplateProblem(null)).toBe('not_synced');
    expect(publicTemplateProblem({ ...base, status: 'PENDING' } as MessageTemplate)).toBe('not_approved');
    expect(publicTemplateProblem({ ...base, status: 'REJECTED' } as MessageTemplate)).toBe('not_approved');
    expect(publicTemplateProblem({ ...base, category: 'Marketing' })).toBe('not_utility');
    expect(publicTemplateProblem({ ...base, category: 'Authentication' })).toBe('not_utility');
    expect(publicTemplateProblem({ ...base, header_type: 'document' })).toBe('media_header');
  });

  function templateDb(rows: unknown[]) {
    const chain = {
      select: () => chain,
      eq: () => chain,
      then: (resolve: (value: unknown) => void) => resolve({ data: rows, error: null }),
    };
    return { from: () => chain } as never;
  }

  it('uses the send core lookup and refuses unsynced, unapproved or marketing templates', async () => {
    await expect(assertPublicTemplateAllowed(templateDb([base]), 'a1', 'appt_update', 'en')).resolves.toBeUndefined();
    for (const rows of [[], [{ ...base, status: 'PENDING' }], [{ ...base, category: 'Marketing' }]]) {
      await expect(assertPublicTemplateAllowed(templateDb(rows), 'a1', 'appt_update', 'en')).rejects.toMatchObject({ code: 'template_not_allowed', status: 403 });
    }
    // A language that is not synced is not sent "anyway" through the API.
    await expect(assertPublicTemplateAllowed(templateDb([base]), 'a1', 'appt_update', 'hi')).rejects.toMatchObject({ code: 'template_not_allowed' });
  });
});
