import { describe, expect, it } from 'vitest';
import {
  META_ID_INPUT_PROPS,
  SECRET_INPUT_PROPS,
  isMetaIdOrEmpty,
  looksLikeMetaAccessToken,
} from './credential-fields';

describe('WhatsApp credential fields (autofill guard)', () => {
  it('accepts numeric Meta ids and rejects autofilled emails or text', () => {
    expect(isMetaIdOrEmpty('')).toBe(true);
    expect(isMetaIdOrEmpty(' 100234567890123 ')).toBe(true);
    for (const bad of ['owner@clinic.example', 'admin', '1234 5678', '+919876543210', '12a4']) {
      expect(isMetaIdOrEmpty(bad)).toBe(false);
    }
  });

  it('rejects an email or a short saved password in the access-token field', () => {
    expect(looksLikeMetaAccessToken(`EAA${'x'.repeat(180)}`)).toBe(true);
    for (const bad of ['owner@clinic.example', 'hunter2', 'a'.repeat(31), `EAA${'x'.repeat(40)} trailing words`]) {
      expect(looksLikeMetaAccessToken(bad)).toBe(false);
    }
  });

  it('marks the ids as non-login numeric fields and the token as a new secret', () => {
    expect(META_ID_INPUT_PROPS.autoComplete).toBe('off');
    expect(META_ID_INPUT_PROPS.inputMode).toBe('numeric');
    expect(META_ID_INPUT_PROPS['data-1p-ignore']).toBe('true');
    expect(SECRET_INPUT_PROPS.autoComplete).toBe('new-password');
    expect(SECRET_INPUT_PROPS['data-lpignore']).toBe('true');
  });
});
