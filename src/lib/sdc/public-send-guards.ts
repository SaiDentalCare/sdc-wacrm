// ============================================================
// KareOps Connect (SDC Phase 4): small, additive guards for the public
// API used by the dental dispatcher.
//
// - `contact_id` on POST /api/v1/messages: the send must go to an
//   EXISTING contact with exactly that id and number. Nothing is
//   created; a mismatch is a definite refusal (409 contact_mismatch).
// - Template sends on POST /api/v1/messages (Phase 4A): only a synced,
//   APPROVED, utility template without a media header. Checked before the
//   Idempotency-Key is reserved, so a refusal is definite (403
//   template_not_allowed) and nothing is sent. The dashboard inbox, which
//   uses /api/whatsapp/send, is unchanged.
// - GET /api/v1/templates: a read-only projection of the synced
//   `message_templates` rows, so a caller can refuse unapproved,
//   marketing, authentication, media-header or dynamic-button templates
//   before it asks to send one.
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js';

import { isUuid } from '@/lib/api/v1/pagination';
import { normalizePhone, parseInternationalPhone } from '@/lib/whatsapp/phone-utils';
import { resolveTemplateRow } from '@/lib/whatsapp/template-body';
import { SendMessageError } from '@/lib/whatsapp/send-message';
import type { MessageTemplate } from '@/types';
import { templateContentHash } from './utility-templates';

const MISMATCH =
  'The contact_id does not belong to an existing contact with this number. Nothing was sent or created.';

/** Parses the optional `contact_id` body field. `undefined` when absent; throws when malformed. */
export function parseContactIdField(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string' || !isUuid(value)) {
    throw new SendMessageError('bad_request', "'contact_id' must be a contact UUID", 400);
  }
  return value.toLowerCase();
}

/**
 * Throws `contact_mismatch` (409) unless `contactId` is an existing
 * contact of `accountId` whose number is `to`. Read-only.
 */
export async function assertExistingContactForSend(
  db: SupabaseClient,
  accountId: string,
  contactId: string,
  to: string,
): Promise<void> {
  const digits = parseInternationalPhone(to);
  if (!digits) {
    throw new SendMessageError(
      'bad_request',
      "'to' must be an international phone number with a leading + and country code (e.g. +14155550123)",
      400,
    );
  }
  const { data, error } = await db
    .from('contacts')
    .select('id, phone')
    .eq('account_id', accountId)
    .eq('id', contactId)
    .maybeSingle();
  if (error) throw new SendMessageError('db_error', 'Failed to read the contact', 500);
  const row = data as { id: string; phone: string | null } | null;
  if (!row || normalizePhone(row.phone ?? '') !== normalizePhone(digits)) {
    throw new SendMessageError('contact_mismatch', MISMATCH, 409);
  }
}

/** Post-resolution check: the resolved contact must be the requested one, and must not be new. */
export function assertResolvedContact(
  expected: string,
  resolved: { contactId: string; contactCreated: boolean },
): void {
  if (resolved.contactCreated || resolved.contactId.toLowerCase() !== expected) {
    throw new SendMessageError('contact_mismatch', MISMATCH, 409);
  }
}

export interface ApiTemplate {
  name: string;
  language: string | null;
  category: string;
  status: string;
  header_type: string | null;
  header_has_variables: boolean;
  body_text: string;
  body_param_count: number;
  footer_text: string | null;
  has_dynamic_buttons: boolean;
  /** SDC 9B.1: hash of the synced content; Dental binds it from preview to submission. */
  content_hash: string;
}

const VARIABLE = /\{\{\s*(\d+)\s*\}\}/g;

/** Highest positional placeholder in a template string (`{{3}}` → 3). Named placeholders count as unknown (-1). */
export function placeholderCount(text: string | null | undefined): number {
  const source = String(text ?? '');
  if (/\{\{\s*[A-Za-z_][\w]*\s*\}\}/.test(source)) return -1;
  let max = 0;
  for (const match of source.matchAll(VARIABLE)) max = Math.max(max, Number(match[1]));
  return max;
}

/** The public projection of a synced template. No ids, no media URLs, no sample values. */
export function serializeTemplate(row: MessageTemplate): ApiTemplate {
  const headerType = row.header_type ? String(row.header_type).toLowerCase() : null;
  return {
    name: row.name,
    language: row.language ?? null,
    category: String(row.category ?? '').toLowerCase(),
    status: String(row.status ?? 'DRAFT').toUpperCase(),
    header_type: headerType,
    header_has_variables: headerType === 'text' && placeholderCount(row.header_content) !== 0,
    body_text: row.body_text ?? '',
    body_param_count: placeholderCount(row.body_text),
    footer_text: row.footer_text ?? null,
    has_dynamic_buttons: (row.buttons ?? []).some(
      (button) => button.type === 'COPY_CODE' || (button.type === 'URL' && /\{\{/.test(button.url ?? '')),
    ),
    // SDC 9B.1: binds a Dental preview to exactly this synced content (see utility-templates.ts).
    content_hash: templateContentHash(row),
  };
}

const TEMPLATE_REFUSED =
  'Only approved utility templates without media headers can be sent through the API. Nothing was sent.';
const MEDIA_HEADERS = new Set(['image', 'video', 'document', 'location']);

/** Why a synced template row may not be sent through the public API, or null when it may. */
export function publicTemplateProblem(row: MessageTemplate | null): string | null {
  if (!row) return 'not_synced';
  const view = serializeTemplate(row);
  if (view.status !== 'APPROVED') return 'not_approved';
  if (view.category !== 'utility') return 'not_utility';
  if (view.header_type && MEDIA_HEADERS.has(view.header_type)) return 'media_header';
  return null;
}

/**
 * Throws `template_not_allowed` (403) unless the template the send core would
 * use (same lookup, same language fallback) is an approved utility template
 * without a media header. Read-only; nothing is reserved or created.
 */
export async function assertPublicTemplateAllowed(
  db: SupabaseClient,
  accountId: string,
  templateName: string,
  templateLanguage: string | null,
): Promise<void> {
  const resolved = await resolveTemplateRow(db, accountId, templateName, templateLanguage);
  if (resolved.malformed || publicTemplateProblem(resolved.row)) {
    throw new SendMessageError('template_not_allowed', TEMPLATE_REFUSED, 403);
  }
}
