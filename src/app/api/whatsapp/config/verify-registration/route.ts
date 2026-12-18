import { NextResponse } from 'next/server'
import { getSessionUser, resolveProfileAccountId } from '@/lib/auth/session-user'
import { decrypt } from '@/lib/whatsapp/encryption'
import {
  getPhoneRegistration,
  getSubscribedApps,
  verifyPhoneNumber,
  type MetaPhoneRegistration,
} from '@/lib/whatsapp/meta-api'
import { appSubscriptionState } from '@/lib/whatsapp/waba-pairing'
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit'
import { getT } from '@/lib/i18n/translate'

const t = getT('Api')

/**
 * GET /api/whatsapp/config/verify-registration
 *
 * Diagnostic endpoint — confirms the user's saved phone number is
 * actually reachable on Meta's side. Solves the failure mode that
 * surfaced the multi-number bug originally: "UI says Connected but
 * Meta isn't delivering events."
 *
 * Three checks run independently so the UI can show which step
 * passes and which fails:
 *
 *   1. phone_info  — GET /{phone_number_id} succeeds
 *   2. waba_subscription — our app appears in
 *                    GET /{waba_id}/subscribed_apps
 *   3. registered_at — local timestamp set by POST /config when
 *                    /register last succeeded; NULL means the
 *                    number was saved but never actually subscribed
 *
 * Returns 200 in every case so the UI can render diagnostic detail
 * rather than a generic error toast. The combined `live` flag is
 * what the UI badges on.
 */
export async function GET() {
  const session = await getSessionUser()
  if (!session.ok) return session.response
  const { supabase, user } = session

  const limit = checkRateLimit(`whatsapp-admin:${user.id}`, RATE_LIMITS.whatsappAdmin)
  if (!limit.success) return rateLimitResponse(limit)

  // whatsapp_config is per account (017), so teammates see the same state.
  const accountId = await resolveProfileAccountId(supabase, user.id)
  if (!accountId) {
    return NextResponse.json({
      live: false,
      checks: { config_exists: false },
      message: t('common.profileNotLinked'),
    })
  }

  const { data: config } = await supabase
    .from('whatsapp_config')
    .select('*')
    .eq('account_id', accountId)
    .maybeSingle()

  if (!config) {
    return NextResponse.json({
      live: false,
      checks: { config_exists: false },
      message: t('whatsappConfig.noConfigShort'),
    })
  }

  let accessToken: string
  try {
    accessToken = decrypt(config.access_token)
  } catch {
    return NextResponse.json({
      live: false,
      checks: {
        config_exists: true,
        token_decryptable: false,
      },
      message:
        t('whatsappConfig.tokenUndecryptable'),
    })
  }

  const checks: {
    config_exists: boolean
    token_decryptable: boolean
    phone_metadata_ok: boolean
    waba_subscribed_to_app: boolean | null
    /** Any app at all is subscribed to the WABA (possibly not ours). */
    waba_has_any_app: boolean | null
    /** META_APP_ID is among the subscribed apps; null when it is not set. */
    waba_app_id_match: boolean | null
    /** Meta reports the number registered on the Cloud API (platform_type). */
    registered_on_meta: boolean | null
    /** registered_at: /register succeeded here, or a signed inbound webhook reached this deployment. */
    locally_marked_registered: boolean
  } = {
    config_exists: true,
    token_decryptable: true,
    phone_metadata_ok: false,
    waba_subscribed_to_app: null,
    waba_has_any_app: null,
    waba_app_id_match: null,
    registered_on_meta: null,
    locally_marked_registered: config.registered_at != null,
  }
  let metaRegistration: MetaPhoneRegistration | null = null
  const errors: string[] = []

  // 1. Phone metadata
  try {
    await verifyPhoneNumber({
      phoneNumberId: config.phone_number_id,
      accessToken,
    })
    checks.phone_metadata_ok = true
    // Read-only: Meta's own view of registration and webhook routing. A
    // coexistence number registered elsewhere never sets registered_at
    // here until a signed inbound webhook arrives.
    metaRegistration = await getPhoneRegistration({
      phoneNumberId: config.phone_number_id,
      accessToken,
    })
    const platform = metaRegistration.platform_type?.toUpperCase() ?? null
    checks.registered_on_meta = platform === null ? null : platform === 'CLOUD_API'
  } catch (err) {
    errors.push(
      t('whatsappConfig.phoneCheckFailed', { message: err instanceof Error ? err.message : String(err) }),
    )
  }

  // 2. WABA subscription — only meaningful if we have a waba_id
  if (config.waba_id) {
    try {
      const subs = await getSubscribedApps({
        wabaId: config.waba_id,
        accessToken,
      })
      // Meta lists every app subscribed to this WABA, not only ours.
      // With META_APP_ID set, only that app counts as "this app".
      const state = appSubscriptionState(subs, process.env.META_APP_ID)
      checks.waba_has_any_app = state.subscribed
      checks.waba_app_id_match = state.appIdMatch
      checks.waba_subscribed_to_app = state.appIdMatch ?? state.subscribed
      if (!state.subscribed) {
        errors.push(
          t('whatsappConfig.wabaNoApps'),
        )
      } else if (state.appIdMatch === false) {
        errors.push('The WABA is subscribed to a different Meta app, not the one in META_APP_ID, so its webhooks go to that app.')
      }
    } catch (err) {
      errors.push(
        t('whatsappConfig.wabaCheckFailed', { message: err instanceof Error ? err.message : String(err) }),
      )
    }
  } else {
    errors.push(
      t('whatsappConfig.noWabaId'),
    )
  }

  const live =
    checks.phone_metadata_ok &&
    (checks.waba_subscribed_to_app ?? false) &&
    checks.locally_marked_registered

  return NextResponse.json({
    live,
    checks,
    errors,
    last_registration_error: config.last_registration_error ?? null,
    registered_at: config.registered_at ?? null,
    subscribed_apps_at: config.subscribed_apps_at ?? null,
    // Facts as Meta reports them; nothing here is written back.
    meta_registration: metaRegistration,
  })
}
