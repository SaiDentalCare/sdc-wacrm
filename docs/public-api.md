# Public API (`/api/v1`)

The public API lets you drive your wacrm instance from your own
scripts and automations — send messages, manage contacts, launch
broadcasts — without going through the dashboard UI.

> **Status:** stable. Authentication, scopes, rate limiting, the
> messages / contacts / conversations / broadcasts endpoints, and
> outbound event [webhooks](#webhooks) all ship now.

## Authentication

Every request authenticates with an **API key**, sent as a bearer
token:

```
Authorization: Bearer wacrm_live_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx
```

Keys are **account-scoped**: a key acts on exactly one account, the
one it was created in. There is no cross-account access.

### Creating a key

In the dashboard: **Settings → API keys → New API key**. Only
**admins and owners** can create keys.

1. Give the key a name (after the integration that will use it).
2. Grant the **scopes** it needs — nothing more (see below).
3. Copy the key. **The full key is shown exactly once.** wacrm
   stores only a SHA-256 hash, so it can never be shown again. If you
   lose it, revoke it and create a new one.

### Revoking a key

**Settings → API keys → Revoke.** Revocation is effective on the
key's next request. Revoked keys stay in the list as an audit trail.

## Scopes

A key can do only what its scopes allow — independent of who created
it. Grant the minimum.

| Scope                | Allows                                   |
| -------------------- | ---------------------------------------- |
| `messages:send`      | Send WhatsApp messages                   |
| `messages:read`      | Read messages and delivery status        |
| `contacts:read`      | List and read contacts                   |
| `contacts:write`     | Create and update contacts               |
| `conversations:read` | List and read conversations              |
| `broadcasts:send`    | Launch broadcast campaigns               |
| `webhooks:manage`    | Register and manage outbound webhooks    |

A key with **no scopes** still authenticates and can call
`GET /api/v1/me` — useful for verifying a key works.

## Response envelope

Every response uses one of two shapes:

```jsonc
// success
{ "data": { /* ... */ } }

// failure
{ "error": { "code": "forbidden", "message": "This API key is missing the 'messages:send' scope" } }
```

Branch on `error.code` (stable); `error.message` is for humans and
may be reworded.

| Status | `code`         | Meaning                                          |
| ------ | -------------- | ------------------------------------------------ |
| 401    | `unauthorized` | Missing / malformed / unknown / revoked / expired key |
| 403    | `forbidden`    | Valid key, but missing the required scope        |
| 429    | `rate_limited` | Per-key rate limit exceeded                      |
| 400    | `bad_request`  | Malformed input                                  |
| 404    | `not_found`    | No such resource                                 |
| 500    | `internal`     | Server error                                     |
| 503    | `unavailable`  | The key could not be verified right now — retry  |

## Rate limits

Requests are limited **per key**: **120 requests per minute**. On a
`429`, these headers tell you when to retry:

- `Retry-After` — seconds until the window resets
- `X-RateLimit-Limit`, `X-RateLimit-Remaining`, `X-RateLimit-Reset`

> The limiter is in-memory and **per process**. A single-instance
> deploy (the common case for a self-hosted fork) is fine as-is. If
> you scale to multiple instances, swap the limiter for a shared
> store (Redis/Upstash) — see the note at the top of
> `src/lib/rate-limit.ts`. The limit is otherwise unenforced across
> instances.

## Endpoints

### `GET /api/v1/me`

Returns the account a key is bound to and the scopes it carries.
Requires only a valid key (no scope). Use it to verify a key works
and to discover its scopes.

```bash
curl https://your-crm.example.com/api/v1/me \
  -H "Authorization: Bearer wacrm_live_xxx"
```

```json
{
  "data": {
    "account": { "id": "…", "name": "Acme Inc" },
    "key": { "id": "…", "scopes": ["messages:send"] }
  }
}
```

### `POST /api/v1/messages`

Send a WhatsApp message to a phone number. Scope: `messages:send`. You
pass an **E.164 number**, not an internal id — the endpoint
finds-or-creates the contact + conversation, then sends. An optional
`name` names the contact only when this call creates it; an existing
contact's name is never changed.

`to` must start with `+` followed by the country code (`+14155550123`;
spaces, dashes and parentheses between the digits are fine). A number
without the `+` is rejected with `400 bad_request` even when it happens
to be the right digits: the API can't tell `14155550123` (US, with
country code) from `4155551212` (a US national number that Meta would
deliver to +41, Switzerland), so it doesn't guess.

```bash
curl -X POST https://your-crm.example.com/api/v1/messages \
  -H "Authorization: Bearer wacrm_live_xxx" \
  -H "Content-Type: application/json" \
  -d '{ "to": "+14155550123", "type": "text", "text": "Hi 👋" }'
```

`type` is `text` (default), `template`, or a media kind (`image` /
`video` / `document` / `audio`). Media needs `media_url` (and optional
`filename`); `text` doubles as the caption. `media_url` is either a
public `https` URL or an `/api/media/…` URL from one of your own
messages; the latter is sent to Meta as a signed link valid for 24
hours. `template` needs a
`template` object:

```jsonc
{
  "to": "+14155550123",
  "type": "template",
  "template": {
    "name": "order_update",
    "language": "en_US",
    "params": ["A123"]        // positional body vars, or a structured object
  },
  "reply_to_message_id": "<uuid>"   // optional; must be in the same conversation
}
```

Response (201):

```json
{
  "data": {
    "message_id": "…",
    "whatsapp_message_id": "wamid.…",
    "conversation_id": "…",
    "contact_id": "…",
    "contact_created": true
  }
}
```

Domain error codes beyond the table above: `whatsapp_not_configured`
(400), `meta_error` (502 — the request reached Meta and it rejected the
send), `template_malformed` (500).

KareOps Connect (SDC Phase 9B.1): under SDC free-only mode `template` is
refused with `paid_message_blocked`, except in hosted development on the
unfunded Meta test sender (`SDC_WHATSAPP_ACCEPTANCE=meta_test_text`) with
`SDC_UTILITY_TEMPLATES=enabled`. Then only an exact `name:language` pair from
`SDC_UTILITY_TEMPLATE_ALLOWLIST` is sent, with positional body values only
(1–60 characters each, single line, no links), and the service window is not
required. Each send needs an `Idempotency-Key`, an existing `contact_id`, an
opted-in test recipient and `acceptance_mode: "meta_test_text"`. Immediately
before submission Connect re-reads the template from Meta (APPROVED, UTILITY,
same language, header, body, footer and buttons) and the WABA funding.
Buttons may only be QUICK_REPLY, PHONE_NUMBER or a static URL to `/portal…`
on an origin in `KAREOPS_WELCOME_LINK_ORIGINS`. Dental also sends
`template.content_hash`, the value `GET /api/v1/templates` returned when
staff confirmed the message; a different current hash is refused. Refusals
are 403 and nothing is sent: `template_not_allowed`, `template_changed` or
`template_params_invalid`.

KareOps Connect (SDC Phase 9B.2, default off): on the controlled live sender
(`SDC_WHATSAPP_ACCEPTANCE=live_business`) the same rules apply when
`SDC_LIVE_UTILITY_TEMPLATES=enabled` is also set, with
`acceptance_mode: "live_business"`. Before submission each send reserves the
approval row's `template_ceiling_micros` from the sender-wide budget
(`utility_template` feature, `sdc_007`). No ceiling, no room or a disabled
feature is refused before any Meta call. A definite Meta 4xx (not 408)
releases the hold, and an unknown outcome keeps it. A 2xx answer for a live
send adds `sender_budget` to the response:
`{ state, feature, currency: "INR", reserved_micros, settled_micros, rate_card_ref }`,
where `state` is `reserved | accepted | delivered | failed | released | settled`.
`GET /api/v1/message-reservations/{key}` adds the same object.

`purpose: "reminder"` (SDC Phase 9D) is accepted only for a template, only
in hosted development with `SDC_REMINDER_AUTOMATION=enabled` and only with an
`Idempotency-Key` of the form `sdcr:<24 hex>:<24 hex>`. Otherwise the request
is refused, and nothing is sent: `400` for a bad key, `403` otherwise (`testing_message_not_allowed` or `paid_message_blocked`). It uses the `reminder`
budget feature at the template ceiling, and in simulation it needs no utility
template switch. Any other `purpose` value is `400`.

`GET /api/v1/whatsapp/health?acceptance=1` (scope `messages:send`) reports
`hosted_test_send`, `acceptance_mode`, `utility_templates`,
`live_utility_templates`, `welcome_automation` and `reminder_templates`. Each
flag is true only when its switch and, on the live sender, its budget feature
and ceiling are ready. For the live sender it also reports
`sender_budget { currency, service_ceiling_micros, template_ceiling_micros,
daily_remaining_micros, monthly_remaining_micros, unresolved, expires_at }`,
otherwise null.

KareOps Connect (SDC Phase 4B): when a send that carries an
`Idempotency-Key` is refused by Meta with a 4xx, the `meta_error` body also
carries Meta's identifiers, never more of Meta's text than `message`
already holds:

```json
{ "error": { "code": "meta_error", "message": "Meta API error: …",
             "meta": { "code": 131030, "subcode": null, "fbtrace_id": "A1b2…" } } }
```

The reservation keeps the same identifiers at the end of its
`error_message` (`[meta_code=131030 meta_subcode=- fbtrace_id=A1b2…]`), so
`GET /api/v1/message-reservations/{key}` shows them later.

### `GET /api/v1/contacts`

List contacts, newest first. Scope: `contacts:read`. Paginated (see
[Pagination](#pagination)). Optional filters: `?search=` (matches name
or phone) and `?tag=<tagId>`.

```json
{
  "data": [
    {
      "id": "…", "phone": "+14155550123", "name": "Jane Doe",
      "email": null, "company": "Acme", "avatar_url": null,
      "tags": [{ "id": "…", "name": "vip", "color": "#3b82f6" }],
      "referral_source": {
        "source_type": "ad", "source_id": "…",
        "source_url": "https://fb.me/…", "headline": "Spring sale",
        "ctwa_clid": "…"
      },
      "referral_received_at": "…",
      "created_at": "…", "updated_at": "…"
    }
  ],
  "meta": { "next_cursor": "…" }
}
```

`referral_source` is the contact's first-touch lead source: the
`referral` object Meta attaches to the first inbound message that came
from a Click-to-WhatsApp ad or a post. Only the first one is kept, so
later referrals never overwrite it. Possible keys are `source_type`
(`ad` or `post`), `source_id`, `source_url`, `headline`, `body`,
`media_type`, `image_url`, `video_url`, `thumbnail_url` and `ctwa_clid`;
absent ones are omitted. `referral_received_at` is when that message
was sent. Both are `null` for contacts that did not arrive through a
referral, and both are read-only.

### `POST /api/v1/contacts`

Create a contact. Scope: `contacts:write`. `phone` (E.164, leading `+`
and country code required — same rule as `POST /api/v1/messages`) is
required; `name`, `email`, `company`, and `tags` (an array of tag names,
created if missing) are optional. **Find-or-create by phone:** an existing
match returns `200` with the existing contact; a new contact returns
`201`. For an existing contact, `name`, `email` and `company` are left
unchanged and `tags` are **added** to the tags it already has (none are
removed); use `PATCH` to replace its tags. The response body is the serialized contact (same shape as the
list rows above).

### `GET` / `PATCH /api/v1/contacts/{id}`

Read or update one contact. Scopes: `contacts:read` / `contacts:write`.
`PATCH` updates only the fields you send (`name`, `email`, `company`);
pass `tags` (an array of tag names) to replace the contact's tags. A
contact in another account returns `404`.

### `GET /api/v1/conversations`

List conversations, newest first. Scope: `conversations:read`.
Paginated. Optional filters: `?status=` (`open` / `pending` / `closed`)
and `?contact_id=`. Each conversation embeds its contact + tags.

### `GET /api/v1/conversations/{id}`

Read one conversation. Scope: `conversations:read`. `404` if it belongs
to another account.

### `GET /api/v1/conversations/{id}/messages`

List a conversation's messages, newest first. Scope: `messages:read`.
Paginated. Each message includes its `direction` (`inbound` /
`outbound`), `status` (delivery state), `whatsapp_message_id`, and
`content_*`. The conversation is verified to belong to your account
first (`404` otherwise).

Attachments stored by wacrm have a `media_url` of the form
`/api/media/<bucket>/<path>`, relative to your deployment. The storage
buckets are private, so fetch it from your deployment with the same
`Authorization: Bearer …` header (scope `messages:read`). The response
is a `302` redirect to a signed Supabase Storage URL that expires after
15 minutes. Media belonging to another account returns `404`.

### `POST /api/v1/broadcasts`

Launch a template broadcast to a list of recipients. Scope:
`broadcasts:send`. The broadcast + its recipient rows are persisted
immediately and the sends fan out in the background, so the call
returns fast — poll `GET /api/v1/broadcasts/{id}` for progress.

```bash
curl -X POST https://your-crm.example.com/api/v1/broadcasts \
  -H "Authorization: Bearer wacrm_live_xxx" \
  -H "Content-Type: application/json" \
  -d '{
        "name": "July promo",
        "template_name": "promo_july",
        "template_language": "en_US",
        "recipients": [
          { "to": "+14155550123", "params": ["Jane"] },
          { "to": "+14155550124" }
        ]
      }'
```

Recipients are capped at **1000 per request** — split larger sends.
Invalid phone numbers — including any without a leading `+` and country
code — are dropped and counted as `rejected`; if none are valid the
request fails with `400 bad_request`. Recipients that resolve to a
contact already listed earlier in the same request are messaged once and
counted as `duplicates`. Response (202):

```json
{
  "data": {
    "broadcast_id": "…",
    "status": "sending",
    "total_recipients": 2,
    "accepted": 2,
    "rejected": 0,
    "duplicates": 0
  }
}
```

### `GET /api/v1/broadcasts/{id}`

Broadcast status + counts. Scope: `broadcasts:send`. `status` moves
`sending` → `sent`; `delivered_count` / `read_count` keep climbing as
Meta delivery webhooks arrive. `404` for another account's broadcast.

## Pagination

Every list endpoint pages the same way. Request a page size with
`?limit=` (default 50, max 100) and read the next page with the opaque
`meta.next_cursor` from the previous response:

```
GET /api/v1/contacts?limit=50
→ { "data": [ … ], "meta": { "next_cursor": "eyJ…" } }

GET /api/v1/contacts?limit=50&cursor=eyJ…
→ { "data": [ … ], "meta": { "next_cursor": null } }   // last page
```

Cursors are keyset-based (stable under concurrent inserts). Pass the
cursor back verbatim — don't parse it. `next_cursor: null` means the
last page. A malformed or tampered cursor is ignored and the first page
is returned.

## Webhooks

Rather than polling, register an endpoint and wacrm will POST to it when
things happen in your account. **Migration required:** apply
`supabase/migrations/028_webhook_endpoints.sql`.

### Events

| Event                    | Fires when                                        |
| ------------------------ | ------------------------------------------------- |
| `message.received`       | An inbound message arrives from a contact         |
| `message.status_updated` | A message you sent changed delivery status        |
| `conversation.created`   | A new conversation is opened for a contact (by an inbound message or `POST /api/v1/messages`) |

### Managing endpoints

All under scope `webhooks:manage`.

- `POST /api/v1/webhooks` — register `{ "url": "https://…", "events": ["message.received"] }`. `url` must be `https://` and must not embed a username or password (`https://user:pass@…` is rejected with `400`; verify deliveries with the signing secret instead). **The response includes `secret` exactly once** — store it to verify signatures; wacrm keeps only an encrypted copy.
- `GET /api/v1/webhooks` — list your endpoints (never returns the secret).
- `GET /api/v1/webhooks/{id}` — read one.
- `PATCH /api/v1/webhooks/{id}` — update `url`, `events`, or `is_active` (re-enabling clears the failure counter).
- `DELETE /api/v1/webhooks/{id}` — remove one.

```bash
curl -X POST https://your-crm.example.com/api/v1/webhooks \
  -H "Authorization: Bearer wacrm_live_xxx" \
  -H "Content-Type: application/json" \
  -d '{ "url": "https://example.com/hooks/wacrm", "events": ["message.received"] }'
# → 201 { "data": { "id": "…", "url": "…", "events": [...], "secret": "whsec_…" } }
```

### Delivery payload

Every delivery is a POST with this envelope; `id` is a unique per-
delivery uuid you can dedupe on, and `data` varies by `event`:

```json
{
  "id": "8f3c…",
  "event": "message.received",
  "occurred_at": "2026-07-01T12:00:00.000Z",
  "account_id": "…",
  "data": { /* per-event, see below */ }
}
```

`data` by event:

```jsonc
// message.received
{ "conversation_id": "…", "contact_id": "…", "whatsapp_message_id": "wamid.…", "content_type": "text", "text": "Hi 👋" }
// conversation.created
{ "conversation_id": "…", "contact_id": "…" }
// message.status_updated
{ "whatsapp_message_id": "wamid.…", "conversation_id": "…", "status": "delivered" }
```

Headers: `X-Wacrm-Event`, `X-Wacrm-Webhook-Id`, and `X-Wacrm-Signature`.

### Verifying the signature

`X-Wacrm-Signature: t=<unix_seconds>,v1=<hex>` where `v1 =
HMAC-SHA256(secret, "${t}.${rawBody}")`. Recompute it over the **raw
request body** and compare in constant time; reject if `t` is more than
a few minutes old (replay protection).

```js
const [, t, v1] = header.match(/t=(\d+),v1=([0-9a-f]+)/);
const expected = crypto.createHmac('sha256', secret)
  .update(`${t}.${rawBody}`).digest('hex');
const ok = crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(v1));
```

### Delivery semantics

Delivery is **best-effort**: a single attempt per event with a short
timeout, and **redirects are not followed**. `message.status_updated`
covers messages wacrm stores (inbox + API sends), not broadcast-only
sends, and — because providers re-send and re-order status callbacks —
the same status may arrive more than once or out of order; **dedupe on
`id` and don't assume ordering**. Each consecutive failure increments
`failure_count`; after enough consecutive failures the endpoint is
auto-disabled (`is_active: false`) — re-enable it with `PATCH` (which
resets the counter). Durable retry-with-backoff (a delivery queue) is a
future enhancement; today, treat missed deliveries as possible and
reconcile with the read endpoints when it matters.

**Target restrictions (SSRF).** The `url` must be `https://` and must
resolve to a public address — requests to `localhost`, private/RFC1918
ranges, link-local (incl. cloud metadata `169.254.169.254`), and similar
internal targets are refused at delivery time.

## Roadmap

The public API now covers messaging, contacts, conversations,
broadcasts, and outbound webhooks — the full scope of
[#245](https://github.com/ArnasDon/wacrm/issues/245). Future ideas
(deals/pipelines, templates, flows, a delivery queue for webhooks) are
not yet scheduled.

## KareOps Connect additions (SDC branch)

Additive, and only on the SDC branch (`docs/kareops-connect.md`). The
existing contracts above are unchanged.

### `Idempotency-Key` on `POST /api/v1/messages`

An optional header (8–200 characters: letters, digits, `.`, `_`, `:` or `-`)
scoped to the API key's account. The key is reserved before Meta is
contacted, so concurrent or repeated requests with the same key send at most
once.

| Situation | Response |
| --- | --- |
| First request | Normal `201`, or the normal error |
| Repeat after success | The original `201` body, header `Idempotent-Replayed: true` |
| Repeat while the first is still sending | `409 idempotency_in_progress`, `Retry-After: 2` |
| Same key, different payload | `422 idempotency_key_reused` |
| Repeat after a definite failure (validation, policy, consent, Meta 4xx) | Sent again, once, under the same key |
| Outcome ambiguous (timeout, network error, Meta 5xx, crash, expired lease) | `502 outcome_unknown` first, then `409 outcome_unknown` on every repeat. **Never resent automatically** |
| Meta accepted but storing failed | `500 db_error` first; a repeat returns `201` with `message_id: null` |

Without the header, behaviour is exactly as documented above.

The dashboard's internal `POST /api/whatsapp/send` uses the same mechanism
(keys namespaced per signed-in user). It is not part of the public API.

### `contact_id` on `POST /api/v1/messages`

Optional (a contact UUID). With it, the message goes only to that
**existing** contact, and only if its number is `to`. Nothing is created:
a missing contact, a different number, or a resolution that would create
or pick another contact is refused with `409 contact_mismatch` before
anything is sent. Without it, behaviour is unchanged (find-or-create by
number). Used by the dental dispatcher, which must never create contacts.

### Template eligibility on `POST /api/v1/messages`

A `type: "template"` send through the public API is accepted only for a
template that is synced locally, `APPROVED`, in the **utility** category and
without an image, video, document or location header. The row is found with
the same lookup the send uses (including its language fallback); a language
that is not synced is refused rather than sent "anyway". Anything else gets
`403 template_not_allowed` before the `Idempotency-Key` is reserved or any
contact is resolved, so nothing is sent and the refusal is definite.
Marketing and authentication templates, and templates still pending or
rejected, cannot be sent through the API whatever the account policy says.
The dashboard inbox (`/api/whatsapp/send`) and broadcasts are unchanged.

### `GET /api/v1/templates`

Scope `messages:send`. The account's synced WhatsApp templates, read from
the local `message_templates` rows (never Meta), so a sender can refuse
templates it must not send before asking to send one. Response:

```json
{ "data": [ { "name": "appointment_update", "language": "en", "category": "utility",
              "status": "APPROVED", "header_type": null, "header_has_variables": false,
              "body_text": "Hello {{1}}, your visit is on {{2}}.", "body_param_count": 2,
              "footer_text": null, "has_dynamic_buttons": false,
              "content_hash": "<64 hex characters>" } ] }
```

`content_hash` (SDC Phase 9B.1) is a SHA-256 over the row's name, language,
category, status, header text, body, footer and buttons. It changes whenever
a sync changes any of them.

`category` is lower-case; `status` is the normalized Meta status;
`body_param_count` is `-1` for named placeholders. No ids, media URLs or
sample values are returned. At most 500 templates.

### `GET /api/v1/message-reservations/{key}`

Scope `messages:read`. Returns `{ idempotency_key, status, attempt_count,
message_id, whatsapp_message_id, conversation_id, contact_id, error_code,
error_message, lease_expires_at, released_at, created_at, updated_at }`, where
`status` is `sending | sent | failed | unknown`. Reading reconciles without
contacting Meta:

- a `sending` reservation past its lease becomes `unknown`;
- an `unknown` reservation whose message is stored becomes `sent`.

### `POST /api/v1/message-reservations/{key}/release`

Scope `messages:send`. Body `{ "confirm_not_sent": true }`. Only an `unknown`
reservation can be released, after you have confirmed (for example with
`GET /api/v1/conversations/{id}/messages`) that it was not delivered. The
release is recorded with the API key id, and the next request with the same
key sends.

### `POST /api/v1/message-reservations/{key}/void` (Phase 6A)

Scope `messages:send`. Body `{ "confirm_never_send": true }`. Makes the key
permanently unusable, so no request with it can ever send:

- no reservation yet: a voided reservation is recorded;
- a `failed` reservation (nothing was sent): it becomes voided;
- an already voided key: `200` again (`created: false`).

Refused with `409 already_sent` (the message was sent), `409 in_progress`
(a request is sending) or `409 outcome_unknown` (an `unknown` reservation:
check the inbox, then release it first). `400` for an invalid key. Any later
`POST /api/v1/messages` with a voided key returns `422
idempotency_key_reused` and sends nothing. The dental app voids a key before
an Admin may mark an uncertain message "not sent". Voided rows are purged with
the other reservations after 30 days.

### `GET` / `PUT /api/v1/contacts/{id}/consent`

Scopes `contacts:read` / `contacts:write`. `GET` returns `{ contact_id,
status, recorded, source, changed_at, evidence_method }`.

Opt-out (always accepted):

```json
{ "status": "opted_out", "changed_at": "2026-12-17T09:30:00Z" }
```

Opt-in (only with the patient's explicit opt-in on record):

```json
{
  "status": "opted_in",
  "opt_in": {
    "method": "written_form",
    "reference": "CONSENT-FORM-2026-0142",
    "captured_at": "2026-12-17T10:05:00Z",
    "captured_by": "front-desk-2"
  }
}
```

| Field | Rule |
| --- | --- |
| `method` | `whatsapp_message`, `written_form`, `electronic_form` or `verbal_recorded` |
| `reference` | 3–200 characters, an opaque id. For `whatsapp_message`, the wamid of an inbound message from this contact (its time replaces `captured_at`). No phone numbers or patient details |
| `captured_at` | ISO-8601, not in the future, later than the stored opt-out |
| `captured_by` | 3–100 characters: a staff id or role, no patient details |

| Response | Meaning |
| --- | --- |
| `200 { contact_id, status, applied, changed_at, evidence_method? }` | Recorded. `applied: false` when a newer change was already stored |
| `422 opt_in_evidence_required` | `opted_in` without `opt_in` |
| `422 opt_in_evidence_invalid` | `whatsapp_message` reference is not an inbound message from this contact |
| `409 opt_in_predates_opt_out` | The opt-in is not later than the stored opt-out |
| `400 bad_request` | Malformed field, or a phone number in `reference` / `captured_by` |

Every attempt is audited with the API key id. Every send path refuses an
opted-out contact with `403 contact_opted_out`.

### Policy refusals

Sends refused by the clinic policy or by consent return `403` with code
`marketing_disabled`, `outbound_media_disabled`, `external_ai_disabled`,
`template_unverified` or `contact_opted_out`, or `503 consent_unavailable`.
Nothing is sent in any of these cases.

### Free-only messaging (Phase 6A)

KareOps runs **free-only** unless the deployment sets
`KAREOPS_PAID_MESSAGING=enabled` (changing it needs a redeploy). Free-only
means: only free-form text, and only to a conversation whose last customer
message is less than 23 hours old (Meta's 24-hour service window, less a
one-hour safety margin). It applies to every outbound path, not just the API:

| Path | Free-only behaviour |
| --- | --- |
| `POST /api/v1/messages`, `type` other than `text` | `403 paid_message_blocked` (templates) or `403 free_only_text_required` (media, interactive, reactions), before any reservation |
| Text through the shared send core (API and inbox) | `403 service_window_closed`, or `403 service_window_unverified` when the window cannot be read (fails closed) |
| Broadcasts (UI and `POST /api/v1/broadcasts`) | refused with `paid_message_blocked` |
| The Meta `/messages` request itself | anything but `type: "text"` is refused before the request; read receipts and typing indicators are allowed |

There is no budget, Admin or per-request override. Free text is estimated
and reserved at zero.

### Webhook additions

- New events: `contact.opted_out` and `contact.opted_in`. Their data is
  `{ contact_id, conversation_id, whatsapp_message_id, keyword, changed_at }`.
- `message.received` data adds `interactive_reply_id` (null unless a button
  or list option was tapped).
- `message.status_updated` data adds `error_code` and `error_title` when
  `status` is `failed`.

- Phase 6A: `sdc.contact.inbound` fires for every inbound customer message
  (the free window opened). Data is `{ contact_id, conversation_id,
  inbound_at }`: no text, number or name. It is a hint; senders must still
  rely on the send-time window check.
- Phase 6B.4: `sdc.contact.inbound` data adds content-free welcome hints:
  `whatsapp_message_id`, `message_type`, `previous_inbound_at` (the previous
  customer message in the conversation, read excluding this one; null when
  there is none), `previous_inbound_verified` (false when that read failed),
  `consent_keyword`, `unsupported` and `staff_handling` (null unless the
  message could trigger a welcome). Hints only: `POST /api/v1/welcome-messages`
  re-checks everything.

The envelope `id` is still a fresh value per delivery. Dedupe on
`(event, whatsapp_message_id[, status])`.

### `POST /api/v1/welcome-messages` (Phase 6B.4)

One free welcome text into an existing contact's existing conversation, on
the dental server's request. Never creates a contact or conversation. Scope
`messages:send`. Requires `Idempotency-Key: sdcw:<24 hex>:<24 hex>` (the
`sdcw:` prefix marks the stored message as a welcome).

Body: `{ contact_id, conversation_id, trigger_message_id, text }` (text 1-1000
characters; `type`, `template`, `media_url`, `interactive_payload` and `to`
are refused with `400`).

The text is not free-form: before any reservation it must pass the welcome
link rule, else `403 welcome_text_not_allowed`. Every URL must be on an origin
listed in `KAREOPS_WELCOME_LINK_ORIGINS` (comma-separated; https, or http only
for localhost) with path exactly `/portal` (once, required) or `/portal/book`
(at most once), with no query, fragment or credentials; no other link-like text
and no control characters. An empty allowlist refuses every welcome.

Checked under the reservation, immediately before the send, all refusals
`403` and definite (nothing sent):

| Code | When |
| --- | --- |
| `welcome_disabled` | `KAREOPS_AUTOMATED_MESSAGING` and `KAREOPS_WELCOME_AUTOMATION` are not both `enabled` (both off by default). `KAREOPS_WELCOME_AUTOMATION` is read only by the welcome route, so it enables no other automation. Since SDC 6B.5 automations, flows, AI auto-replies and their crons additionally need `KAREOPS_GENERAL_AUTOMATION=enabled`, so the global lock set for the welcome starts none of them |
| `welcome_not_eligible` | conversation not this contact's, trigger not a customer message here, STOP/START keyword, unsupported message, or an earlier customer message less than 24 h before the trigger |
| `welcome_stale` | the trigger is more than 30 minutes old |
| `welcome_staff_handling` | an assigned agent, or a staff (non-welcome, not failed) reply in the last 24 h |
| `welcome_already_sent` | a welcome was stored for the conversation in the last 24 h, or another request (any Idempotency-Key) already holds the atomic guard for this inactivity period |
| `welcome_unverifiable` | a check, or the guard write, could not be completed (fails closed) |

The atomic guard is a row in `sdc_send_reservations` with key
`sdcw-guard:<conversation>:<previous inbound at | none>`, claimed last through
the existing unique `(account_id, idempotency_key)` constraint: of concurrent
requests with different keys exactly one proceeds; a retry with the winning
key passes. No new table or migration.

Then the shared send core applies opt-out, the manual-testing allowlist and
the free 23-hour window. Response and replay rules are those of
`POST /api/v1/messages` (`502 outcome_unknown` is never retried).

SDC Phase 9C: in hosted development the welcome is sent through the acceptance
sender only when `SDC_WELCOME_AUTOMATION=enabled` (default off). Otherwise it
is refused `403` and nothing is sent. Text only. On the live sender it
reserves the service ceiling under the `welcome` budget feature. The 6B.4
switches keep governing every other profile.

### `POST /api/v1/workflow-events` (Phase 9E)

Scope `messages:send`. Dental reports one non-clinical appointment event for a
contact it has linked. Published workflows with the `dental_event` trigger for
that event start, now or after their configured delay. Hosted development only,
with `SDC_WORKFLOW_AUTOMATION=enabled` (default off); otherwise
`409 workflow_automation_off` and nothing starts.

Body (any other field is refused `400`):

```jsonc
{ "event_id": "wf:<appointment>:<version>:appointment.booked", // 8-120 of A-Z a-z 0-9 . _ : -
  "event": "appointment.booked",   // | .rescheduled | .cancelled | .completed
  "contact_id": "<uuid>",          // this account's contact, else 404
  "occurred_at": "<ISO time>",     // at most 24 h old and 5 min ahead, else 409 event_stale
  "appointment_ref": "<16-64 hex>" } // opaque; never an appointment id
```

`202 { "data": { "status": "accepted", "queued": 1, "skipped": [...] } }`.
Idempotent: the same `event_id` never starts a workflow twice (unique
`(account_id, event_key, trigger_type)` on `sdc_workflow_events` and
`(automation_id, event_id)` on `sdc_workflow_runs`), so Dental may deliver an
event again after a lost answer. `409 workflow_paused` while the
account's workflows are paused. Messages leave only through the published
workflow's send steps, each re-checked (consent, opt-out, testing recipients,
sender, sender budget, pause and switches) immediately before it is sent.

### `POST /api/v1/workflow-runs/drain` (Phase 9E)

Scope `messages:send`, empty body. The authenticated timer for delayed workflow
steps: claims at most 10 due runs of the key's account with fenced leases and
stops after 20 s. Dental's one-shot maintenance command calls it, so delayed
steps resume after idle shutdowns on either host; the existing automation cron
also drains. A recovered lease never resends: an in-flight send becomes
`unknown`, a sent one is not repeated. `200 { "data": { "claimed",
"completed", "waiting", "failed", "unknown", "cancelled", "deferred" } }`;
`409 workflow_automation_off` when the switch is off.

### WhatsApp Flows endpoint and Dental bridge (Phase 9F)

`POST /api/sdc/meta-flows/endpoint` is the Flow data endpoint registered in
Meta (`${NEXT_PUBLIC_SITE_URL}/api/sdc/meta-flows/endpoint`). Not an API-key
route: Meta signs the raw body (`X-Hub-Signature-256` with `META_APP_SECRET`,
else `432`) and encrypts it (RSA-OAEP-SHA256 AES key, AES-128-GCM body, with
`SDC_META_FLOW_PRIVATE_KEY`, optionally `SDC_META_FLOW_PREVIOUS_PRIVATE_KEY`
during rotation; else `421`). Responses are encrypted with the flipped IV.
Body at most 64 KB. `404` unless `SDC_META_FLOWS=enabled`. The `flow_token` is
an expiring HMAC token (`SDC_META_FLOW_TOKEN_SECRET`) bound to the account,
contact, published definition and session; anything else, or anything after
the submission, is `427`.

For the appointment request form KareOps calls Dental at
`POST <SDC_FLOW_DENTAL_ORIGIN>/api/integrations/connect/webhooks/flow-booking`,
signed like a webhook delivery (`X-Wacrm-Signature`) with the secret of the
account's active endpoint subscribed to `sdc.contact.inbound` on that origin
(no new secret). Body `{ account_id, action, request_id, sent_at, ... }` with
`action` `options` (dates), `slots` (`date`) or `request` (`session_ref`,
`contact_id`, `mobile`, `full_name`, `dentist_id`, `start_at`, `consent: true`).
Dental answers `{ data }` or `{ code }` (`slot_unavailable`,
`booking_unavailable`, `duplicate`, `rate_limited`, `invalid`); every request
is a staff-approved guest request, and the same `session_ref` is the same
request.

### `sdc.message.status_updated` (Phase 5)

Fires, in addition to `message.status_updated`, when a message sent through
`POST /api/v1/messages` **with an `Idempotency-Key`** advances to `sent`,
`delivered`, `read` or `failed` (the same forward-only rules as the inbox:
duplicates and regressions never fire). Messages sent from the inbox,
broadcasts and other sends without a key never fire it. Data carries
identifiers and the status only, never message text or phone numbers:

```jsonc
{
  "client_reference": "sdc:<clinic>:<record>", // the Idempotency-Key of the send (sdcw: for welcomes)
  "message_id": "…",                           // the stored message
  "whatsapp_message_id": "wamid.…",
  "conversation_id": "…",
  "status": "delivered",                      // sent | delivered | read | failed
  "status_at": "2026-12-18T06:00:00.000Z",    // Meta's timestamp
  "error_code": 131026                         // only when failed
}
```

Statuses that Meta reports before the message row exists are parked and
applied after the insert without firing a webhook; callers that need them
read `GET /api/v1/conversations/{id}/messages` (the dental app does this a
few times after acceptance).

**Bounded retries for `sdc.*` events only.** A network error, timeout,
`429` or `5xx` is retried up to twice (after 1 s and 4 s) with the same
envelope `id`, so the receiver can dedupe on it; each attempt is signed
with a fresh timestamp. `4xx` responses and refused destinations are not
retried. One failure is counted per event, after the last attempt. All
other events keep the single attempt described above.

### `GET /api/v1/whatsapp/health` (Phase 5)

Scope `messages:send`. Reports whether Meta accepts the account's WhatsApp
credentials, so a caller can stop sending when an access token expires.

```jsonc
{ "data": { "status": "auth_failed", "meta_code": 190, "meta_subcode": 463,
            "checked_at": "…", "message": "…", "cached": true } }
```

`status` is `ok`, `auth_failed` (Meta codes 190, 102, 10 and 200, or HTTP
401), `not_configured` (no WhatsApp number connected), `error` (another
Meta `4xx`) or `unavailable`. The result of the Meta check is cached per
account: 10 minutes after success and 1 minute after a failure.
`?refresh=1` bypasses the cache only when the cached result is older than
60 seconds, so the endpoint can never make more than one Meta request per
account per minute. The response never contains the access token, the
phone number id or Meta's error text.

### Registering the dental webhook

The dental app receives `sdc.message.status_updated` and, from Phase 6A,
`sdc.contact.inbound`, `contact.opted_out` and `contact.opted_in` at
`https://<dental-api>/api/integrations/connect/webhooks/wacrm`.

**Phase 6A.1: dashboard (recommended).** A KareOps Admin opens Settings →
Webhooks, chooses Add endpoint, pastes the address (the four dental events
are preselected) and gives the signing secret, shown once, to the dental
Admin (Admin → KareOps Connect → Signing secret). The same section edits
URL and events, enables and disables the endpoint (enabling clears the
failure streak), rotates the secret (shown once; the old one stops working
immediately) and deletes it. It uses the Admin's own session through
`/api/account/webhooks[/{id}[/rotate]]` (admin and owner only, rate limited,
account scoped) and stores only the encrypted secret, so no API key with
`webhooks:manage` is needed. Diagnostics are the stored `last_delivery_at`,
`failure_count` and `is_active` (auto-disabled after 15 consecutive
failures).

Registration also refuses `localhost`, `*.local`, `*.internal` and literal
private or loopback IPs, which delivery never calls anyway. Delivery-time
SSRF checks are unchanged. To test against a server on your own machine,
expose it through an HTTPS tunnel and register the tunnel URL.

**Public API (unchanged).** A KareOps Admin can still register it with a
separate, short-lived key that has only `webhooks:manage`, then revoke
that key. The dental sending key never needs `webhooks:manage`.

```bash
curl -X POST https://<kareops>/api/v1/webhooks \
  -H "Authorization: Bearer <temporary webhooks:manage key>" \
  -H "Content-Type: application/json" \
  -d '{ "url": "https://<dental-api>/api/integrations/connect/webhooks/wacrm",
        "events": ["sdc.message.status_updated", "sdc.contact.inbound",
                   "contact.opted_out", "contact.opted_in"] }'
```

An endpoint registered in Phase 5 is updated in place (the secret is kept):
`PATCH /api/v1/webhooks/{id}` with the same four `events`.
