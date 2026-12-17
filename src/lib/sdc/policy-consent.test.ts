import { describe, expect, it } from 'vitest';

import { normalizeKeyword, parseConsentKeyword } from './consent';
import { policyDefaults, policyRefusal, resolvePolicy, RESTRICTED_POLICY } from './policy';
import { redactPhone, redactPhonesInText } from './redact';

describe('STOP/START keywords', () => {
  it('matches whole-message keywords regardless of case and punctuation', () => {
    expect(parseConsentKeyword('stop', {})).toEqual({ status: 'opted_out', keyword: 'STOP' });
    expect(parseConsentKeyword(' Stop! ', {})?.status).toBe('opted_out');
    expect(parseConsentKeyword('STOP ALL', {})?.status).toBe('opted_out');
    expect(parseConsentKeyword('Unsubscribe', {})?.status).toBe('opted_out');
    expect(parseConsentKeyword('start', {})).toEqual({ status: 'opted_in', keyword: 'START' });
  });
  it('never treats ordinary sentences or appointment words as consent', () => {
    expect(parseConsentKeyword("please don't stop my treatment", {})).toBeNull();
    expect(parseConsentKeyword('cancel', {})).toBeNull();
    expect(parseConsentKeyword('end', {})).toBeNull();
    expect(parseConsentKeyword('', {})).toBeNull();
    expect(parseConsentKeyword(null, {})).toBeNull();
  });
  it('adds configured keywords without ever removing a built-in one', () => {
    const env = { KAREOPS_OPT_OUT_KEYWORDS: 'RUKO', KAREOPS_OPT_IN_KEYWORDS: 'RESUME' };
    expect(parseConsentKeyword('ruko', env)?.status).toBe('opted_out');
    expect(parseConsentKeyword('resume', env)?.status).toBe('opted_in');
    expect(parseConsentKeyword('unsubscribe', env)?.status).toBe('opted_out');
    expect(parseConsentKeyword('stop', { KAREOPS_OPT_IN_KEYWORDS: 'STOP' })?.status).toBe('opted_out');
  });
  it('normalises spacing', () => {
    expect(normalizeKeyword('  opt\tout. ')).toBe('OPT OUT');
  });
});

describe('feature policy', () => {
  it('defaults to restricted unless the deployment opts into upstream defaults', () => {
    expect(policyDefaults({})).toEqual(RESTRICTED_POLICY);
    expect(policyDefaults({ KAREOPS_FEATURE_DEFAULTS: 'upstream' }).marketingEnabled).toBe(true);
  });
  it('lets an account row override the default column by column', () => {
    const policy = resolvePolicy(
      { marketing_enabled: null, outbound_media_enabled: true, external_ai_enabled: null },
      RESTRICTED_POLICY,
    );
    expect(policy).toEqual({ marketingEnabled: false, outboundMediaEnabled: true, externalAiEnabled: false });
  });
  it('refuses media, media-header templates, marketing templates and unverifiable templates', () => {
    expect(policyRefusal(RESTRICTED_POLICY, { messageType: 'document' })?.code).toBe('outbound_media_disabled');
    expect(policyRefusal(RESTRICTED_POLICY, { messageType: 'text' })).toBeNull();
    expect(policyRefusal(RESTRICTED_POLICY, { messageType: 'interactive' })).toBeNull();
    expect(
      policyRefusal(RESTRICTED_POLICY, { messageType: 'template', template: { category: 'Utility', header_type: 'text' } }),
    ).toBeNull();
    expect(
      policyRefusal(RESTRICTED_POLICY, { messageType: 'template', template: { category: 'Marketing' } })?.code,
    ).toBe('marketing_disabled');
    expect(
      policyRefusal(RESTRICTED_POLICY, { messageType: 'template', template: { category: 'Utility', header_type: 'document' } })?.code,
    ).toBe('outbound_media_disabled');
    expect(policyRefusal(RESTRICTED_POLICY, { messageType: 'template', template: null })?.code).toBe('template_unverified');
    const open = { marketingEnabled: true, outboundMediaEnabled: true, externalAiEnabled: true };
    expect(policyRefusal(open, { messageType: 'template', template: null })).toBeNull();
  });
});

describe('log redaction', () => {
  it('keeps only the last four digits', () => {
    expect(redactPhone('+91 98480 12345')).toBe('***2345');
    expect(redactPhone('')).toBe('***');
    expect(redactPhonesInText('send to 919848012345 failed')).toBe('send to ***2345 failed');
  });
});
