// KareOps Connect (SDC Phase 6B.3A): stored message text never keeps a portal access token.
import { describe, expect, it } from 'vitest';
import { redactPortalTokens } from './redact';

describe('redactPortalTokens', () => {
  it('keeps the page and drops the token from temporary portal links', () => {
    const token = 'A'.repeat(20) + '_b-C' + 'd'.repeat(19);
    const text = `Hello, your prescription is ready: https://app.example.invalid/portal/access#t=${token}`;
    const stored = redactPortalTokens(text);
    expect(stored).toBe('Hello, your prescription is ready: https://app.example.invalid/portal/access#t=[secure-link]');
    expect(stored).not.toContain(token);
  });
  it('leaves deep links, other text and empty values unchanged', () => {
    const deep = 'View it here: https://app.example.invalid/portal/prescriptions/aaaaaaaaaaaaaaaaaaaaaaaa';
    expect(redactPortalTokens(deep)).toBe(deep);
    expect(redactPortalTokens(null)).toBeNull();
    expect(redactPortalTokens('')).toBe('');
  });
});
