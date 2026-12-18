// KareOps Connect — the four separate facts behind "is this number live?",
// from the read-only /api/whatsapp/config/verify-registration probe.
// Valid credentials, Cloud API registration, WABA subscription and webhook
// routing are independent; one passing never implies another.

export type ReadinessTone = 'ok' | 'warn' | 'unknown';

export interface ReadinessProbe {
  checks: Record<string, boolean | null | undefined>;
  meta_registration?: {
    platform_type: string | null;
    status: string | null;
    is_on_biz_app: boolean | null;
    webhook_configuration: { application?: string; whatsapp_business_account?: string; phone_number?: string } | null;
  } | null;
}

export interface ReadinessRow {
  key: 'credentials' | 'registration' | 'subscription' | 'webhook';
  label: string;
  tone: ReadinessTone;
  detail: string;
}

/** origin + path, without query, hash or trailing slash; null when not a URL. */
export function callbackTarget(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    const u = new URL(url);
    return `${u.origin}${u.pathname.replace(/\/+$/, '')}`;
  } catch {
    return null;
  }
}

export function readinessRows(probe: ReadinessProbe, expectedWebhookUrl: string): ReadinessRow[] {
  const c = probe.checks;
  const meta = probe.meta_registration ?? null;

  const credentials: ReadinessRow =
    c.phone_metadata_ok === true
      ? { key: 'credentials', label: 'Credentials', tone: 'ok', detail: 'Meta accepts this token for this Phone Number ID.' }
      : { key: 'credentials', label: 'Credentials', tone: 'warn', detail: 'Meta did not accept the token for this Phone Number ID. If the access token expired, enter a new one in these WhatsApp settings and save. If the dental app paused sending, an Admin there then checks and resumes it.' };

  const platform = meta?.platform_type ?? null;
  const coexistence = meta?.is_on_biz_app === true ? ' The number is also on the WhatsApp Business app (coexistence).' : '';
  const registration: ReadinessRow =
    c.registered_on_meta === true
      ? { key: 'registration', label: 'Number registration', tone: 'ok', detail: `Meta reports the number registered on the Cloud API (platform_type ${platform}).${coexistence}` }
      : c.registered_on_meta === false
        ? { key: 'registration', label: 'Number registration', tone: 'warn', detail: `Meta reports platform_type ${platform}: not registered on the Cloud API, so Meta will refuse sends.${coexistence}` }
        : { key: 'registration', label: 'Number registration', tone: 'unknown', detail: 'Meta did not report the registration state.' };

  const subscription: ReadinessRow =
    c.waba_app_id_match === true
      ? { key: 'subscription', label: 'WABA subscription', tone: 'ok', detail: 'The WABA is subscribed to this app (META_APP_ID).' }
      : c.waba_app_id_match === false
        ? { key: 'subscription', label: 'WABA subscription', tone: 'warn', detail: 'The WABA is subscribed only to other app(s); its webhooks go there, not to this app.' }
        : c.waba_has_any_app === false
          ? { key: 'subscription', label: 'WABA subscription', tone: 'warn', detail: 'No app is subscribed to the WABA, so Meta sends no webhooks for it to anyone.' }
          : c.waba_has_any_app === true
            ? { key: 'subscription', label: 'WABA subscription', tone: 'unknown', detail: 'An app is subscribed, but META_APP_ID is not set on the server, so it cannot be confirmed as this app.' }
            : { key: 'subscription', label: 'WABA subscription', tone: 'unknown', detail: 'The subscribed apps could not be read.' };

  const hook = meta?.webhook_configuration ?? null;
  const effective = callbackTarget(hook?.phone_number ?? hook?.whatsapp_business_account ?? hook?.application);
  const expected = callbackTarget(expectedWebhookUrl);
  const seen = c.locally_marked_registered === true ? ' This deployment has a registration record (a /register call or a signed inbound event).' : ' No signed inbound event has reached this deployment yet.';
  const webhook: ReadinessRow =
    effective && expected && effective === expected
      ? { key: 'webhook', label: 'Webhook routing', tone: 'ok', detail: `Meta sends this number's events to this deployment.${seen}` }
      : effective
        ? { key: 'webhook', label: 'Webhook routing', tone: 'warn', detail: `Meta sends this number's events to ${effective}, not to ${expected ?? 'this deployment'}.${seen}` }
        : { key: 'webhook', label: 'Webhook routing', tone: 'unknown', detail: `Meta did not report a callback URL for this number.${seen}` };

  return [credentials, registration, subscription, webhook];
}
