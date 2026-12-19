// ============================================================
// KareOps Connect (SDC Phase 6A.1) — Settings → Webhooks helpers.
//
// The dashboard manages webhook endpoints with the admin's normal
// session (no API key needed). Everything here reuses the existing
// public-API building blocks — `checkWebhookUrl`, `normalizeEvents`,
// `generateWebhookSecret`, the secret-free column list — so the two
// management surfaces can never disagree about what is valid.
//
// Delivery-time SSRF protection (`isDeliverableUrl` in deliver.ts) is
// untouched. The extra check below only rejects targets that delivery
// would refuse anyway (localhost, *.local, literal private IPs), so an
// admin learns at registration rather than from a failure streak.
// ============================================================

import { isIP } from 'node:net';

import { checkWebhookUrl, type WebhookUrlCheck } from '@/lib/webhooks/endpoints';
import { isPrivateOrReservedIp } from '@/lib/webhooks/ssrf';

const INTERNAL_HOST_MESSAGE =
  "'url' points at a local or private address, which webhook delivery never calls. For local testing use an https tunnel to your machine (see the KareOps Connect docs).";

/**
 * `checkWebhookUrl` plus an early refusal of obviously internal hosts.
 * No DNS lookup here: hostnames that resolve privately are still
 * refused at delivery by `isDeliverableUrl`, exactly as before.
 */
export function checkAdminWebhookUrl(input: unknown): WebhookUrlCheck {
  const base = checkWebhookUrl(input);
  if (!base.ok) return base;
  const host = new URL(base.url).hostname.replace(/^\[|\]$/g, '').toLowerCase().replace(/\.$/, '');
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    (isIP(host) !== 0 && isPrivateOrReservedIp(host))
  ) {
    return { ok: false, message: INTERNAL_HOST_MESSAGE };
  }
  return base;
}
