// KareOps Connect — product name shown in the UI, browser title and every
// locale catalogue. Set NEXT_PUBLIC_APP_NAME and rebuild to change it
// (Next inlines NEXT_PUBLIC_* at build time).
//
// The catalogues (messages/*.json) spell the default name; brandMessages()
// swaps it for the configured one when they are loaded (src/i18n/request.ts
// and src/lib/i18n/translate.ts), so no locale file changes per clinic.
// A name containing ICU syntax ({ } < > ' #) or longer than 60 characters
// is ignored: it would break message formatting.
//
// Wire identifiers (X-Wacrm-Signature, wacrm_live_ API keys, browser
// storage keys) are protocol contracts and keep their upstream names. The
// MIT licence and its copyright notice are untouched.
export const DEFAULT_APP_NAME = 'KareOps Connect';

const ICU_UNSAFE = /[{}<>'#]/;

export function resolveAppName(raw: string | undefined): string {
  const name = raw?.trim();
  return name && name.length <= 60 && !ICU_UNSAFE.test(name) ? name : DEFAULT_APP_NAME;
}

export const APP_NAME = resolveAppName(process.env.NEXT_PUBLIC_APP_NAME);

/** Deep copy of a message catalogue with the default name replaced. */
export function brandMessages<T>(messages: T, name: string = APP_NAME): T {
  if (name === DEFAULT_APP_NAME) return messages;
  const walk = (node: unknown): unknown => {
    if (typeof node === 'string') return node.split(DEFAULT_APP_NAME).join(name);
    if (Array.isArray(node)) return node.map(walk);
    if (node && typeof node === 'object') {
      return Object.fromEntries(Object.entries(node).map(([k, v]) => [k, walk(v)]));
    }
    return node;
  };
  return walk(messages) as T;
}
