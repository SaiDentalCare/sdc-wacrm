// Input semantics for the WhatsApp credential form (Settings → WhatsApp).
//
// A plain text field followed by a password field looks like a login form,
// so browsers and password managers filled the WhatsApp Business Account ID
// with a saved email and the access token with a saved password. These
// attributes mark the fields as Meta identifiers and a new secret instead,
// and the validators catch an autofilled value before it reaches Meta.

/** Meta ids (phone number id, WABA id) are decimal digit strings. */
export const META_ID_RE = /^\d+$/;

/** Numeric Meta identifier: not a username, never autofilled. */
export const META_ID_INPUT_PROPS = {
  type: 'text',
  inputMode: 'numeric',
  pattern: '[0-9]*',
  autoComplete: 'off',
  autoCorrect: 'off',
  autoCapitalize: 'off',
  spellCheck: false,
  'data-1p-ignore': 'true',
  'data-lpignore': 'true',
  'data-bwignore': 'true',
  'data-form-type': 'other',
} as const;

/**
 * A secret the user pastes once (access token, webhook verify token). The
 * `new-password` hint stops browsers offering saved passwords; the
 * password-manager hints ask extensions to leave it alone.
 */
export const SECRET_INPUT_PROPS = {
  autoComplete: 'new-password',
  autoCorrect: 'off',
  autoCapitalize: 'off',
  spellCheck: false,
  'data-1p-ignore': 'true',
  'data-lpignore': 'true',
  'data-bwignore': 'true',
  'data-form-type': 'other',
} as const;

/** True for a value that may be a Meta id; empty is left to the required checks. */
export function isMetaIdOrEmpty(value: string): boolean {
  const trimmed = value.trim();
  return trimmed === '' || META_ID_RE.test(trimmed);
}

/**
 * Cheap shape check for a Meta access token. Meta tokens are long, opaque and
 * contain no spaces or "@"; an email address or a short saved password is
 * almost certainly an autofill, not a token. Meta still verifies the token.
 */
export function looksLikeMetaAccessToken(value: string): boolean {
  const trimmed = value.trim();
  return trimmed.length >= 32 && !/[\s@]/.test(trimmed);
}
