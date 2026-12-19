// KareOps Connect (SDC patch W5) — keep phone numbers out of logs.

/** "+91 98480 12345" → "***2345". Short or empty values become "***". */
export function redactPhone(value: string | null | undefined): string {
  const digits = (value ?? '').replace(/\D/g, '');
  return digits.length >= 6 ? `***${digits.slice(-4)}` : '***';
}

/** Replace any run of 7+ digits (optionally with +, spaces or dashes) in free text. */
export function redactPhonesInText(text: string): string {
  return text.replace(/\+?\d[\d\s-]{5,}\d/g, (match) => redactPhone(match));
}

/**
 * KareOps Connect (SDC Phase 6B.3A): a Sai Dental Care temporary portal link carries a one-record access token in
 * its fragment (`/portal/access#t=<43 chars>`). The patient receives it; the stored copy of the message (inbox
 * history, conversation previews) keeps only the page, so nobody with inbox access can reuse the token. The link
 * still needs a one-time code emailed to the patient.
 */
export function redactPortalTokens(text: string): string;
export function redactPortalTokens(text: string | null): string | null;
export function redactPortalTokens(text: string | null): string | null {
  return typeof text === 'string'
    ? text.replace(/(\/portal\/access#t=)[A-Za-z0-9_-]{16,}/g, '$1[secure-link]')
    : text;
}
