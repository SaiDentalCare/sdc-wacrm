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
