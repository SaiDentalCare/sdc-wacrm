# KareOps Connect (SDC integration branch)

KareOps Connect is Sai Dental Care's shared WhatsApp inbox: this repository,
[WACRM](https://github.com/ArnasDon/wacrm) by Arnas Donauskas (MIT), run as a
standalone application with a small, isolated set of clinic patches. Every
upstream feature (inbox, contacts, pipelines, templates, broadcasts,
automations, flows, AI, the public API and webhooks) is kept. Clinic policy
decides which of them may be used.

The licence and copyright notice in [`LICENSE`](../LICENSE) are unchanged and
must stay with every copy. "WhatsApp" is a Meta trademark; nothing here
implies endorsement by Meta.

Architecture and integration contract: `docs/13_KAREOPS_CONNECT_ARCHITECTURE.md`
in the Sai Dental Care documentation set.

---

## 1. Branches and upstream workflow

| Ref | Purpose |
| --- | --- |
| `upstream` remote | `https://github.com/ArnasDon/wacrm.git`. Fetch only; its push URL is deliberately invalid |
| `origin` remote | `SaiDentalCare/sdc-wacrm` (private fork) |
| `upstream-main` | Mirror of `upstream/main`. Never commit to it |
| `sdc` | Integration branch: `upstream-main` plus the patches in §2. Deploy from here |
| `main` | Previous local checkout (stale, with uncommitted local edits). Left untouched |

`sdc` started from the fork's `origin/main` at `187492f` (upstream v0.8.0, PR #857).
The fork's `main` was already identical to upstream at that commit.

### Monthly (or security) update

All steps are manual. Nothing pulls or merges automatically.

```sh
git fetch upstream
git log --oneline upstream-main..upstream/main          # what changed
git diff --stat upstream-main upstream/main -- supabase/migrations
git switch upstream-main && git merge --ff-only upstream/main
git switch sdc && git merge --no-ff upstream-main        # or: git rebase upstream-main
```

Before merging, review:

1. **New migrations** (`supabase/migrations/`): read every one. Apply them to
   Supabase in order, then re-run `supabase/sdc/*.sql` (idempotent).
2. **Changed patch points.** If upstream touched any file in §2, re-read the
   patched function, not just the conflict hunk. Every SDC hunk is marked
   `KareOps Connect (SDC …)`, so `git grep -n "KareOps Connect (SDC"` lists them.
3. **New send paths.** `git grep -n "sendTextMessage\|sendTemplateMessage\|sendMediaMessage\|sendInteractive"`.
   Any new caller outside the guarded paths in §2 must get the same consent
   and policy checks before it is deployed.
4. **New AI entry points.** They must load keys through `loadAiConfig` /
   `loadEmbeddingsKey`, or call `assertFeatureEnabled(…, 'externalAiEnabled')`.

Resolving conflicts: keep upstream's change and re-apply the SDC hunk on top.
Never resolve by dropping a guard. Then run `npm run typecheck` and
`npm test` (with the path caveat in §6), and update §2 if a patch point moved.

**Never** edit or renumber an applied upstream migration, and never put SDC
SQL in `supabase/migrations/`.

---

## 2. Patch inventory

Every patch is additive or a few guarded lines in an upstream file. New code
lives under `src/lib/sdc/`, `src/components/sdc/`, `src/app/api/kareops/`,
`src/app/api/v1/message-reservations/`, `src/app/api/v1/contacts/[id]/consent/`
and `supabase/sdc/`.

| # | Change | Upstream files touched |
| --- | --- | --- |
| W1 | `Idempotency-Key` on `POST /api/v1/messages` **and on dashboard manual sends** (`POST /api/whatsapp/send`). The key is reserved in `sdc_send_reservations` before Meta is contacted. Replays return the stored outcome. Ambiguous outcomes become `unknown` and are never retried; they are reconciled from `messages.sdc_client_reference`, and an explicit, recorded release makes one retryable. New `GET /api/v1/message-reservations/{key}` and `POST …/{key}/release`. The inbox generates one key per send action, reuses it for network retries, and drops an identical send while one is in flight (double click, double Enter) | `src/app/api/v1/messages/route.ts`, `src/app/api/whatsapp/send/route.ts`, `src/components/inbox/message-thread.tsx`, `src/lib/inbox/contact-template-send.ts`, `src/lib/whatsapp/send-message.ts` (`SendMessageError` keeps `cause` and the accepted wamid; `clientReference` param) |
| W2 | Inbound dedupe | None: upstream migration 037 already enforces `(conversation_id, message_id)` |
| W3 | Account policy: marketing (broadcasts and marketing templates), outbound media (media messages and media-header templates) and external AI. Defaults come from `KAREOPS_FEATURE_DEFAULTS`; admins change it in Settings → WhatsApp. Enforced in routes, the broadcast core (also covers API broadcasts and resume), automations, flows and AI config loading; controls are hidden in the UI | `send-message.ts`, `broadcast-core.ts`, `api/whatsapp/broadcast/route.ts`, `api/whatsapp/broadcast/[id]/resume/route.ts`, `api/v1/broadcasts/route.ts`, `lib/automations/meta-send.ts`, `lib/flows/meta-send.ts`, `lib/ai/config.ts`, `api/ai/{config,test,draft,playground}/route.ts`, `components/layout/sidebar.tsx`, `components/inbox/message-composer.tsx`, `app/(dashboard)/settings/page.tsx` |
| W4 | Status regression guard | None: upstream migration 054 and `message-status-sync.ts` already enforce the status ladder |
| W5 | Phone numbers redacted in send and broadcast logs (last 4 digits) | `send-message.ts`, `api/whatsapp/broadcast/route.ts` |
| W6 | `message.received` adds `interactive_reply_id` (null when none); `message.status_updated` adds `error_code` and `error_title` on `failed` | `api/whatsapp/webhook/route.ts` |
| W7 | STOP/START: reviewed whole-message keywords in English, Hindi and Telugu (§2.1) set consent before flows, automations or AI run. Every send path refuses opted-out contacts. API restoration needs recorded evidence of the patient's explicit opt-in, enforced in the route and in the database. New events `contact.opted_out` / `contact.opted_in`; new `GET/PUT /api/v1/contacts/{id}/consent` | `api/whatsapp/webhook/route.ts`, `lib/whatsapp/engine-send.ts` (automations, flows and AI auto-reply), `send-message.ts`, broadcast paths, `lib/webhooks/events.ts` |
| Brand | Product name from `NEXT_PUBLIC_APP_NAME` (default KareOps Connect) in the sidebar, browser title, all four UI catalogues (`en`, `es`, `pt`, `ko`) and Meta error explanations. Catalogues spell the default; `brandMessages()` substitutes the configured name when they load. Wire names (`X-Wacrm-*`, `wacrm_live_` keys, storage keys), code comments and `LICENSE` are unchanged | `src/app/layout.tsx`, `sidebar.tsx`, `messages/*.json`, `src/i18n/request.ts`, `src/lib/i18n/translate.ts`, `src/lib/whatsapp/meta-error-explain.ts` |
| DB hardening | `supabase/sdc/sdc_004_supabase_hardening.sql`: no `anon` EXECUTE on public functions except `peek_invitation`, no `anon` table/sequence privileges, private media buckets. Upstream migrations unchanged | None |
| Tests | `src/lib/sdc/*.test.ts`; `vitest.config.ts` adds `setupFiles` so upstream suites see upstream-equivalent policy and consent stubs (and a fresh double-send guard) | `vitest.config.ts` |

### 2.1 STOP/START keywords (reviewed lists)

Matching is on the **whole message** after normalisation: Unicode NFKC,
Latin upper-casing, zero-width joiners removed, punctuation, emoji and the
danda (।) turned into spaces. Vowel signs and viramas are kept, so रोको and
रोक are different words. Messages longer than 40 characters never match.

| | Opt-out | Opt-in |
| --- | --- | --- |
| English | STOP, STOP ALL, STOPALL, UNSUBSCRIBE, OPT OUT, OPTOUT, STOP MESSAGES, STOP MESSAGING | START, UNSTOP, SUBSCRIBE, OPT IN, OPTIN |
| Hindi | रोकें, रोको, बंद करें, बंद करो, मैसेज बंद करें, मैसेज बंद करो, संदेश बंद करें, संदेश बंद करो · ROKO, ROKEN, BAND KARO, BAND KAREN, BANDH KARO, BANDH KAREN, MESSAGE BAND KARO, MESSAGE BAND KAREN, MSG BAND KARO | शुरू करें, शुरू करो, चालू करें, चालू करो, मैसेज शुरू करें, मैसेज चालू करें · SHURU KARO, SHURU KAREN, CHALU KARO, CHALU KAREN, CHAALU KARO, MESSAGE SHURU KARO, MESSAGE CHALU KARO |
| Telugu | ఆపు, ఆపండి, ఆపేయండి, మెసేజ్‌లు ఆపండి, సందేశాలు ఆపండి · AAPU, AAPANDI, APANDI, AAPEYANDI, APEYANDI, MESSAGES AAPANDI, MESSAGES APANDI | ప్రారంభించండి, మొదలుపెట్టండి · PRARAMBHINCHANDI, MODALUPETTANDI |

Deliberately **not** keywords: CANCEL and END (appointments), bare बंद / BAND
("closed?"), bare शुरू / SHURU ("started"), and any sentence. The lists were
reviewed for dental-context ambiguity; a native Hindi and Telugu speaker on
the clinic staff should sign them off before go-live (checklist §7).
`KAREOPS_OPT_OUT_KEYWORDS` / `KAREOPS_OPT_IN_KEYWORDS` add words and can
never remove a built-in one; a word in both lists opts out.

### 2.2 Explicit opt-in

A STOP can be undone only by the patient's explicit opt-in:

- **Inbound keyword** — the patient's own START message. Its WhatsApp id is
  stored as the proof.
- **API** — `PUT /api/v1/contacts/{id}/consent` with `status: "opted_in"`
  and an `opt_in` object: `method` (`whatsapp_message`, `written_form`,
  `electronic_form`, `verbal_recorded`), an opaque `reference` (form number,
  recording id, or the wamid of the patient's message), `captured_at` and
  `captured_by`. Without it the API answers `422 opt_in_evidence_required`.
  An opt-in that is not later than the stored opt-out answers
  `409 opt_in_predates_opt_out`. For `whatsapp_message` the reference must be
  an inbound message from that contact, and its time is used. References that
  contain a phone number are refused.
- The database enforces the same rule: `sdc_set_contact_consent` raises
  `22023` for an opt-in without proof, and a `CHECK` on
  `sdc_contact_consent_events` rejects such a row.
- Every attempt, applied or not, is in `sdc_contact_consent_events` with the
  evidence and the actor (`webhook` or `api_key:<id>`).

Opting out never needs evidence.

### 2.3 Phase 2 hardening review

| Area | Finding | Action |
| --- | --- | --- |
| Account isolation | Every SDC read and write is filtered by an account id from the server-side auth context (`requireRole`, `requireApiKey`). The consent setter re-checks that the contact belongs to the account. Reservation lookups, reconciliation and release start from an account-scoped row | No gap found. Dashboard keys are also namespaced per user (`ui:<user>:<key>`), so agents cannot replay or block each other's sends |
| Reservation recovery | A crashed or timed-out owner leaves `sending`; once the lease ends, the next reader turns it into `unknown`, never into a resend. A late, definite outcome from the original owner still settles the row. A stale owner cannot overwrite a re-claimed attempt (`attempt_count` guard) | `Retry-After` for an in-progress key is now 2 s instead of the remaining lease (up to 5 min), so clients re-read soon |
| Unknown reconciliation | Reconciliation can only use stored messages (`messages.sdc_client_reference`). A message Meta accepted while the request timed out has no stored row, so it stays `unknown` until a person decides | Dashboard: the agent is told the message may have been delivered; sending again is a new action with a new key. API: `GET` then `POST …/release` |
| Policy cache | A read that started before an admin change could re-cache the old value for 5 s in that process | Fixed with a generation counter. Other processes still converge within 5 s; run one instance |
| Consent keywords | Normalisation stripped combining marks, so Devanagari and Telugu words could never have matched | Fixed: marks are kept and zero-width joiners removed |
| Consent on the send path | The send-path check now reads only `status`, so a missing audit column can never block or unblock sends | — |
| Opt-in | Any API caller with `contacts:write` could restore a STOP | Fixed: evidence required (§2.2) |

### 2.4 Phase 3: dental integration key and credential-form autofill

- **Dental integration key.** The dental server uses a public-API key (Settings → API keys), never the Supabase service-role key.
  - Phase 3 needs only `contacts:read` and `conversations:read`; `messages:read` is optional.
  - Add `messages:send` (Phase 4) and `webhooks:manage` (Phase 5) only when those phases ship.
  - The dental app refuses a key that holds `broadcasts:send`.
  - The dental app opens `/inbox` and `/inbox?c=<conversation id>` in a new tab. There is no iframe and no SSO.
  - See the dental project's `docs/14_KAREOPS_CONNECT_PHASE3.md` (next to this worktree).
- **Autofill fix (Settings → WhatsApp).** Browsers treated the credential form as a login form and filled the WABA ID with a saved email and the access token with a saved password.
  - The Meta ID inputs are now named, numeric (`inputMode`, `pattern`) and `autocomplete="off"`, with an inline digits-only error.
  - The token inputs use `autocomplete="new-password"`.
  - All fields carry password-manager ignore hints.
  - Saving refuses a token that is shorter than 32 characters or contains a space or `@` (`accessTokenInvalid`, in all four locales).
  - The input attributes and checks live in `src/lib/whatsapp/credential-fields.ts`, with tests.
  - No API, schema or stored credential changed.

### Guarantees and limits

- Consent and policy **fail closed**. If `sdc_contact_consent` cannot be read,
  nothing is sent (`consent_unavailable`, 503). If `sdc_account_policies`
  cannot be read, the account is treated as restricted.
- Keyword matching is whole-message only. CANCEL and END are not keywords
  because patients use them about appointments.
- `GET /api/v1/message-reservations/{key}` never contacts Meta. A reservation
  that cannot be matched to a stored message stays `unknown`, and only a
  person (via the dental server) can release it.
- Dashboard sends: one key per send action, reused only for network retries
  and for `409 idempotency_in_progress`. A definite answer is never retried.
  If every attempt loses the connection, the agent sees "the message may have
  been sent"; the uploaded media is kept in that case because Meta may still
  fetch it. An identical send (same conversation and content) is dropped
  while one is in flight and for 1.5 s after it starts.
- Without an `Idempotency-Key` header both send routes behave as upstream.
  Only the SDC inbox code sends the header; other dashboard callers (none
  today) would be unprotected.
- Staff can still type a free-text reply to a contact who has not opted out;
  Meta's 24-hour window still applies.
- Media uploads in the composer are hidden while media is off. Uploading
  alone sends nothing.

---

## 3. Configuration

| Variable | Default | Effect |
| --- | --- | --- |
| `NEXT_PUBLIC_APP_NAME` | `KareOps Connect` | Sidebar, browser title and all UI catalogues (build time). Ignored if it contains `{ } < > ' #` or exceeds 60 characters |
| `KAREOPS_FEATURE_DEFAULTS` | `restricted` | Default for every account setting not chosen in the UI. `upstream` turns all three on |
| `KAREOPS_OPT_OUT_KEYWORDS` | empty | Extra whole-message opt-out keywords, added to the reviewed lists (§2.1) |
| `KAREOPS_OPT_IN_KEYWORDS` | empty | Extra whole-message opt-in keywords, added to the reviewed lists |
| `KAREOPS_SEND_LEASE_MS` | `300000` | Lease for an idempotent send; past it the outcome is `unknown` |

All upstream variables still apply (`.env.example`). The required ones for
the clinic:

- `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY`;
- `ENCRYPTION_KEY`, `META_APP_SECRET`, `AUTOMATION_CRON_SECRET`;
- `NEXT_PUBLIC_SITE_URL`. Set it: without it, invite links fall back to the
  request host or `https://wacrm.tech`. Also set `ALLOWED_INVITE_HOSTS`.

**Feature flags in the UI:** Settings → WhatsApp → *Clinic messaging policy*.
Admins and owners can switch each feature on or off, and everyone else sees it
read-only. Changes are stored in `sdc_account_policies` with the user and time;
other server processes pick them up within 5 seconds.

---

## 4. Supabase

### Setup and migration order

Production project (automatic API grants off, automatic RLS on): follow
[`kareops-supabase-production.md`](kareops-supabase-production.md), which has
the compatibility review, ordered CLI commands, `.env.local` template,
dashboard settings, verification and rollback. Summary:

1. Create the project and pick the region **ap-south-1 (Mumbai)**.
2. Apply `supabase/migrations/*.sql` in filename order. Either use the SQL
   editor, or run `supabase link --project-ref <ref>` and then `supabase db push`.
3. Apply `supabase/sdc/sdc_001…004` in order, then run `supabase/sdc/verify.sql`:
   every row must be `true` (see `supabase/sdc/README.md`). A database that had
   an earlier `sdc_002` applied is upgraded by re-running it.
4. Under Auth → URL configuration, set the site URL and redirect URLs (`docs/auth-emails.md`).
5. Create the first user. In Settings → WhatsApp, connect the number; in
   Settings → Templates, sync from Meta.
6. Create the dental integration API key with scopes `messages:send`,
   `messages:read`, `contacts:read`, `contacts:write`, `conversations:read`
   and `webhooks:manage`. Do **not** grant `broadcasts:send`.

### Supabase Free: limits, privacy and upgrade triggers

Development and production start on the Free plan. Check the current limits
at supabase.com/pricing before go-live; at the time of writing they are:

- 500 MB database, 1 GB file storage, 5 GB egress a month;
- **two active projects** in total, so dev plus prod uses the whole allowance;
- projects pause after about a week without activity;
- no downloadable backups or point-in-time recovery;
- no SLA, community support only.

Privacy: Supabase stores patient phone numbers, names and message text (see
the data-ownership table in the architecture doc). Sign Supabase's DPA, record
the processing in the clinic's data inventory, and keep the project in India.
Contact sync sends only the number and first name; never clinical data.

Free-plan safeguards:

- Point the uptime monitor at `/api/health`. It queries the database, so
  traffic never looks idle.
- Export consent weekly, for example
  `pg_dump --data-only -t sdc_contact_consent -t sdc_contact_consent_events`,
  and store it encrypted. Opt-outs are legal records and Free has no backups.

**Upgrade to a paid plan** when any of these happens:

- the database passes 400 MB or storage passes 800 MB;
- egress passes 4 GB in a month;
- a pause is observed;
- a third project is needed;
- the pilot ends and patient traffic becomes routine (backups and PITR become mandatory);
- the clinic needs an SLA.

---

## 5. Local development

Against a hosted DEV project:

```sh
cp .env.example .env.local        # fill with a DEV Supabase project; never production keys
npm ci
npm run dev                       # http://localhost:3000
npm run typecheck
npm test
```

Against a local Supabase stack (Docker + Supabase CLI, no cloud project):
follow `supabase/sdc/README.md` → *Local stack*. It boots Postgres, Auth,
Storage and Realtime in Docker, replays `supabase/migrations/`, applies
`supabase/sdc/`, and prints the URL and keys for `.env.local`.

Use a Meta **test number** for development and set
`WHATSAPP_TEMPLATES_DRY_RUN=true`. Webhooks from Meta need a public HTTPS
tunnel to `/api/whatsapp/webhook`.

Test caveat: `vitest.config.ts` builds the `@app-messages` alias with
`new URL(...).pathname`. That is percent-encoded when the checkout path
contains non-ASCII characters (for example an emoji folder), and every suite
importing translations then fails with "Cannot find package
'@app-messages'". Clone into an ASCII path to run the suite.

---

## 6. Hostinger deployment (Business plan, to verify)

The upstream README recommends Hostinger's managed Node.js "Web App". The
requirements below are **unverified on the clinic's plan**; check each one
before relying on it.

| Requirement | Why |
| --- | --- |
| Node **≥ 22.12** | `package.json` engines |
| A persistent `next start` process, no idle sleep | Webhook processing runs inside `after()` after the 200 is returned |
| Exactly one instance | Rate limits and the 5-second policy cache are per process. Idempotency, consent and status ordering are safe across instances; the limits are not |
| Enough memory for `next build` (about 2 GB) | Otherwise build locally or in CI and deploy the `standalone` output |
| HTTPS subdomain, planned `connect.saidentalcare.in` | Meta webhooks, staff access and the dental server's API calls |
| Outbound HTTPS to `graph.facebook.com` and `*.supabase.co` | Sends and the database |
| A cron job (or external pinger) every 5 minutes: `GET /api/automations/cron` and `GET /api/flows/cron` with header `x-cron-secret: $AUTOMATION_CRON_SECRET` | Wait steps and flow sweeps |
| Environment variables set in hPanel, never committed | Secrets |
| Deploys from the `sdc` branch of the private fork | Not `main` |
| Log retention, and logs readable only by administrators | Logs contain ids, never phone numbers (W5) |

The fallback if any of these is unavailable is the repository's `Dockerfile`
(standalone output) on a VPS.

---

## 7. Meta number cutover checklist (prepare only; do not perform yet)

Preparation (safe now):

- [ ] The dental server's direct Meta path is off (Phase 1). `WHATSAPP_*`
      variables are removed from the dental hosting and the old token revoked.
- [ ] KareOps Connect is deployed on its HTTPS subdomain; `/api/health` is green.
- [ ] Supabase migrations plus `supabase/sdc/*` are applied; the clinic policy
      is checked (marketing, media and AI all off).
- [ ] Utility templates are approved and synced; no marketing templates are used.
- [ ] `AUTOMATION_CRON_SECRET` is set and the cron jobs are verified against a
      dev project.
- [ ] The dental API key is created with the scopes in §4; the webhook endpoint
      is registered for `message.received`, `message.status_updated`,
      `conversation.created`, `contact.opted_out` and `contact.opted_in`.
- [ ] A staff pilot on a Meta **test number** has passed: STOP blocks the
      inbox, API, automations and flows; START restores; a repeated
      Idempotency-Key does not send twice; double-clicking Send in the inbox
      sends once.
- [ ] A native Hindi and a native Telugu speaker on staff have signed off the
      keyword lists in §2.1 (add words with the env variables if needed).
- [ ] The front desk has a written procedure for recording an explicit
      opt-in (form or recording reference) before anyone restores consent.
- [ ] The two-step verification PIN for the clinic number is on hand.

Cutover (a separately approved change window):

1. In Meta App → WhatsApp → Configuration, set the callback URL to
   `https://<subdomain>/api/whatsapp/webhook` and use the verify token from
   Settings → WhatsApp.
2. Subscribe the WABA to the app and register the number with its PIN
   (Settings → WhatsApp performs both).
3. Send a test template to an internal phone; reply STOP, then START; check
   the inbox, the events and the dental side.
4. Monitor `/api/health`, failed messages and `unknown` reservations for 48 hours.

Rollback: in Meta, point the callback URL back to its previous value (or
unsubscribe the app). With the dental direct path retired, rollback means "no
WhatsApp automation", not "back to direct Meta sends".

---

## 8. Security and rollback

- **Secrets:** `SUPABASE_SERVICE_ROLE_KEY`, `ENCRYPTION_KEY`, `META_APP_SECRET`,
  `AUTOMATION_CRON_SECRET`, the API key and the webhook secret live only in
  hosting environment variables or the dental server's secret store. To rotate
  `ENCRYPTION_KEY`, follow `docs/encryption-key-rotation.md`.
- **Webhook signatures and account isolation** are upstream code and are not
  modified (`isSignedByAccountApp`, per-account config lookup, the
  `X-Wacrm-Signature` HMAC).
- **RLS:** the SDC tables allow members to SELECT only; writes go through the
  service role after a server-side role check. `sdc_send_reservations` is
  service-role only.
- **Logs:** phone numbers are redacted in the send and broadcast paths.
  Message text is never logged by SDC code.
- **Application rollback:** redeploy the previous `sdc` commit. The SDC tables
  are additive, so the upstream app ignores them. To remove them entirely, see
  `supabase/sdc/README.md`, and export consent first.
- **Kill switch:** in Settings → WhatsApp, turn marketing, media and AI off.
  To stop all automation sends, deactivate automations and flows in their
  pages. The dental server has its own messaging kill switch.
