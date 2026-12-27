// ============================================================
// KareOps Connect (SDC Phase 9G) — approved non-clinical clinic knowledge.
//
// Reuses the existing knowledge base documents (ai_knowledge_documents).
// A clinic admin approves a document under one category (FAQ, business
// hours, services, booking policy); the approval is bound to the SHA-256 of
// the content approved, so an edited document is excluded until it is
// approved again. Guarded drafts read approved documents directly, bounded,
// with no embeddings call: nothing is sent to an embeddings provider.
// ============================================================

import { createHash } from 'node:crypto';

import type { SupabaseClient } from '@supabase/supabase-js';

import { redactText, type KnowledgeEntry } from './context';

export const KNOWLEDGE_CATEGORIES = ['faq', 'business_hours', 'services', 'booking_policy'] as const;
export type KnowledgeCategory = (typeof KNOWLEDGE_CATEGORIES)[number];
const MAX_DOCS = 12;
const MAX_DOC_CHARS = 1_200;
const MAX_TOTAL_CHARS = 4_000;

export const contentSha256 = (content: string) => createHash('sha256').update(String(content ?? ''), 'utf8').digest('hex');

interface ApprovalRow { document_id: string; category: string; content_sha256: string; approved_at: string }
interface DocumentRow { id: string; title: string; content: string; updated_at?: string | null }

async function approvals(admin: SupabaseClient, accountId: string): Promise<ApprovalRow[] | null> {
  const { data, error } = await admin
    .from('sdc_ai_knowledge_approvals')
    .select('document_id, category, content_sha256, approved_at')
    .eq('account_id', accountId)
    .order('approved_at', { ascending: true })
    .limit(50);
  return error ? null : ((data ?? []) as ApprovalRow[]);
}

/** Approved, unchanged documents only, redacted and bounded. Any read failure yields no knowledge. */
export async function loadApprovedKnowledge(admin: SupabaseClient, accountId: string): Promise<KnowledgeEntry[]> {
  try {
    const rows = await approvals(admin, accountId);
    if (!rows?.length) return [];
    const { data, error } = await admin
      .from('ai_knowledge_documents')
      .select('id, title, content')
      .eq('account_id', accountId)
      .in('id', rows.slice(0, MAX_DOCS).map((row) => row.document_id));
    if (error || !Array.isArray(data)) return [];
    const byId = new Map((data as DocumentRow[]).map((doc) => [doc.id, doc]));
    const entries: KnowledgeEntry[] = [];
    let total = 0;
    for (const row of rows.slice(0, MAX_DOCS)) {
      const doc = byId.get(row.document_id);
      if (!doc || contentSha256(doc.content) !== row.content_sha256) continue;
      const content = redactText(doc.content).slice(0, MAX_DOC_CHARS);
      const title = redactText(doc.title).slice(0, 120);
      if (!content || total + content.length > MAX_TOTAL_CHARS) continue;
      total += content.length;
      entries.push({ category: row.category, title, content });
    }
    return entries;
  } catch {
    return [];
  }
}

export interface KnowledgeListing { id: string; title: string; category: KnowledgeCategory | null; approved_at: string | null; stale: boolean }

export async function listKnowledgeApprovals(admin: SupabaseClient, accountId: string): Promise<KnowledgeListing[] | null> {
  const rows = await approvals(admin, accountId);
  if (!rows) return null;
  const { data, error } = await admin
    .from('ai_knowledge_documents')
    .select('id, title, content')
    .eq('account_id', accountId)
    .order('created_at', { ascending: false })
    .limit(100);
  if (error) return null;
  const byDoc = new Map(rows.map((row) => [row.document_id, row]));
  return ((data ?? []) as DocumentRow[]).map((doc) => {
    const approval = byDoc.get(doc.id);
    return {
      id: doc.id,
      title: doc.title,
      category: (approval?.category as KnowledgeCategory | undefined) ?? null,
      approved_at: approval?.approved_at ?? null,
      stale: Boolean(approval && approval.content_sha256 !== contentSha256(doc.content)),
    };
  });
}

/** Approves the document's current content. The document must belong to the caller's account. */
export async function approveKnowledge(
  admin: SupabaseClient, accountId: string, userId: string, documentId: string, category: KnowledgeCategory,
): Promise<'approved' | 'not_found' | 'failed'> {
  const { data, error } = await admin
    .from('ai_knowledge_documents')
    .select('id, content')
    .eq('id', documentId)
    .eq('account_id', accountId)
    .maybeSingle();
  if (error) return 'failed';
  if (!data) return 'not_found';
  const { error: upsertError } = await admin.from('sdc_ai_knowledge_approvals').upsert({
    document_id: documentId, account_id: accountId, category, content_sha256: contentSha256((data as DocumentRow).content),
    approved_by: userId, approved_at: new Date().toISOString(),
  }, { onConflict: 'document_id' });
  return upsertError ? 'failed' : 'approved';
}

export async function revokeKnowledge(admin: SupabaseClient, accountId: string, documentId: string): Promise<boolean> {
  const { error } = await admin.from('sdc_ai_knowledge_approvals').delete().eq('document_id', documentId).eq('account_id', accountId);
  return !error;
}
