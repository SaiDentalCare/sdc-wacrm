# KareOps Connect — production Supabase setup

Applies to the Sai Dental Care production project: Supabase Free, region
ap-south-1 (Mumbai), created with:

- Data API enabled;
- **automatic API grants disabled** (new `public` tables and sequences get no
  grants for `anon`, `authenticated` or `service_role`);
- **automatic RLS enabled** (an event trigger turns RLS on for every new
  `public` table).

The KareOps **development** project is a different project and must never be
linked from this checkout while production work is in progress. Every command
below names the production project explicitly.

Nothing in this document has been run. It was prepared by reading the SQL;
run the verification in §5 before go-live.

---

## 1. Review: execution order and compatibility

| Order | Files | Notes for this project |
| --- | --- | --- |
| 1 | `supabase/migrations/001…049` | Create every table with RLS and policies. They rely on no default grant while running (they run as the table owner). The auto-RLS trigger is redundant with their own `ENABLE ROW LEVEL SECURITY` |
| 2 | `051…063` (050 and 056 do not exist) | Same |
| 3 | `064_explicit_api_grants.sql` | **The compatibility migration for this setting.** Grants `authenticated` CRUD and `service_role` ALL on every existing table and sequence; narrows `notifications` UPDATE to `read_at`; hides `pending_message_statuses`; sets default privileges so later tables get the same. `anon` gets schema USAGE only |
| 4 | `065…070` | No new tables. 066 and 067 narrow `messages` and `whatsapp_config` writes; 069 makes all media buckets private |
| 5 | `supabase/sdc/sdc_001…003` | SDC tables. Each revokes 064's default grants from its own tables and grants only members SELECT plus `service_role` ALL. `sdc_send_reservations` is service-role only. RLS is enabled explicitly |
| 6 | `supabase/sdc/sdc_004_supabase_hardening.sql` | New: least-privilege fixes found in this review (below) |
| 7 | `supabase/sdc/sdc_005_message_origin.sql` | Phase 3B: nullable `messages.sdc_origin` (WhatsApp Business app echoes), CHECK, and a trigger so only `service_role` can set it. No backfill |

Upstream CI (`.github/workflows/migrations.yml` with `supabase/ci/new-project-grants-*.sql`)
simulates this project: it strips every grant and default privilege, re-applies
064 and asserts the result (RLS everywhere, no `anon` read, `service_role`
CRUD, `authenticated` grants, grants for tables created later).

### Findings

| Area | Result |
| --- | --- |
| Automatic API grants off | Compatible. 064 restores exactly the grants the app needs; tables after 064 inherit them through 064's default privileges. Kept on purpose: future upstream migrations rely on it, and automatic RLS keeps any table without policies closed |
| Automatic RLS on | Compatible. Upstream already enables RLS on every table (CI asserts it); the SDC files do too. Tables meant to be server-only (`pending_message_statuses`, `sdc_send_reservations`) have RLS and no user grants |
| `anon` and tables | No table or sequence grant at all. `sdc_004` also revokes any and removes default `anon` grants, matching upstream's own CI assertion |
| `anon` and functions | **Gap, fixed in `sdc_004`.** Postgres grants EXECUTE to PUBLIC, and Supabase also grants it to `anon`. `anon` could call `is_account_member`, `touch_presence`, `redeem_invitation`, `set_member_role`, `transfer_account_ownership`, `match_ai_knowledge_*` and some trigger functions over `/rest/v1/rpc`. Without a session they raise `Unauthorized`, return `false` or fail on table permissions, so nothing leaked, but `sdc_004` revokes PUBLIC/`anon` on every non-extension function except `peek_invitation` and re-grants exactly what `authenticated` and `service_role` had |
| `peek_invitation` | Anonymous by design (the `/join/<token>` page before sign-in). Takes a SHA-256 hash of a 256-bit token and returns the account name, role and expiry. Acceptable; the route adds IP rate limiting, direct RPC calls do not |
| SECURITY DEFINER | About 30 functions (including the SDC consent setter). All set `search_path` (`verify.sql` re-checks). The ones that write across accounts are granted only to `service_role`; the member RPCs check `auth.uid()` and the caller's role inside. `sdc_set_contact_consent` is service-role only and re-checks that the contact is in the account |
| Account isolation | Enforced by RLS through `is_account_member(account_id, role)` on every account table; server routes add explicit `account_id` filters on service-role queries. SDC adds no user-writable table |
| Auth | `on_auth_user_created` on `auth.users` (017) creates a personal account and profile for every new user (SECURITY DEFINER, owner `postgres`). **The app has no sign-up gate**: anyone who can reach `/signup` gets an empty personal account. It cannot see clinic data, but it can use the deployment. Close sign-ups after onboarding (§4) |
| Realtime | `messages`, `conversations`, `message_reactions`, `flow_runs`, `notifications` and `member_presence` are in `supabase_realtime`. The app uses `postgres_changes` on public channels only, filtered by RLS for the subscriber. `authenticated` has SELECT on all six through 064. No SDC table is published. Realtime "allow public access" must stay on; no Broadcast/Presence authorisation is used |
| Storage | `avatars`, `flow-media` and `chat-media` are private (069; re-asserted by `sdc_004`). The old "publicly readable" SELECT policies were dropped (043). Reads are member-scoped (`authenticated` only); uploads require `owner`/`admin`/`agent` in the account folder. The app serves media through `/api/media` with short-lived signed URLs. Write policies have no `TO` clause but all require `auth.uid()`, so `anon` is refused |
| pgvector | `030` runs `CREATE EXTENSION IF NOT EXISTS vector` without a schema, so it is installed in `public`. Do **not** pre-create it in `extensions`: `match_ai_knowledge_semantic` pins `search_path = public` and would not find the `<=>` operator. The Security Advisor warning `extension_in_public` is expected and accepted. External AI is off by clinic policy anyway |
| Data API exposure | Exposed schemas should be `public` and `graphql_public` only. GraphQL is not used |

---

## 2. Prerequisites (on the Mac, once)

```sh
brew install supabase/tap/supabase      # CLI; CI pins 2.113.0
brew install libpq                      # psql client only
export PATH="$(brew --prefix libpq)/bin:$PATH"
supabase --version
psql --version
```

From the Supabase dashboard of the **production** project, note (do not paste
into any file in the repository):

- project ref (Project Settings → General);
- database password (set at creation; reset it under Database Settings if lost);
- Session pooler connection string (Connect → Session pooler). The direct
  connection is IPv6-only on Free; the session pooler works over IPv4.

---

## 3. Ordered setup commands

Optional rehearsal first, entirely local (Docker; no cloud project). The local
stack keeps the old automatic grants, so the second command replays upstream
CI's simulation of this project inside a transaction that is rolled back:

```sh
supabase start && supabase db reset --local --no-seed
db=$(docker ps --filter name=supabase_db_ --format '{{.Names}}' | head -n 1)
cat supabase/ci/new-project-grants-before.sql supabase/migrations/064_explicit_api_grants.sql \
    supabase/ci/new-project-grants-after.sql | docker exec -i "$db" psql -U postgres -d postgres -v ON_ERROR_STOP=1
for f in supabase/sdc/sdc_00{1,2,3,4}_*.sql supabase/sdc/verify.sql; do
  docker exec -i "$db" psql -U postgres -d postgres -v ON_ERROR_STOP=1 < "$f" || break
done
```

Production:

Run from the `wacrm-sdc` checkout on branch `sdc`. Each step says what it
changes.

```sh
# 1. Work from the SDC checkout; nothing uncommitted should surprise you.
cd "/Users/sharanreddy/Desktop/🌈/SaiDentalCare/sdc/wacrm-sdc"
git status --short && git branch --show-current            # expect: sdc

# 2. Sign in to the CLI (browser; token kept in the macOS keychain).
supabase login

# 3. Identify the projects. Copy the PRODUCTION ref (Mumbai). Do not use the dev ref.
supabase projects list
PROD_REF="<production-project-ref>"

# 4. This checkout must not be linked to anything yet (no output expected).
cat supabase/.temp/project-ref 2>/dev/null

# 5. Link to production. Enter the database password at the prompt
#    (not with -p, so it stays out of shell history).
supabase link --project-ref "$PROD_REF"
test "$(cat supabase/.temp/project-ref)" = "$PROD_REF" && echo "linked to production"

# 6. Read-only: the remote must have no migrations yet.
supabase migration list --linked

# 7. Read-only: show what would be applied (001…070, 68 files).
supabase db push --linked --dry-run

# 8. Apply the upstream migrations (asks for confirmation).
supabase db push --linked

# 9. Read-only: every local migration now shows a remote version.
supabase migration list --linked

# 10. SDC SQL. Paste the Session pooler URI (with the password) at the prompt;
#     it is not echoed and not stored in history.
read -rs SUPABASE_DB_URL && export SUPABASE_DB_URL
for f in supabase/sdc/sdc_001_account_policies.sql \
         supabase/sdc/sdc_002_contact_consent.sql \
         supabase/sdc/sdc_003_send_reservations.sql \
         supabase/sdc/sdc_004_supabase_hardening.sql \
         supabase/sdc/sdc_005_message_origin.sql; do
  echo "== $f"
  psql "$SUPABASE_DB_URL" -X -v ON_ERROR_STOP=1 -f "$f" || break
done 2>&1 | tee sdc-apply.log            # keep: sdc_004 lists every function it changed

# 11. Read-only verification: every row must be ok = t.
psql "$SUPABASE_DB_URL" -X -v ON_ERROR_STOP=1 -f supabase/sdc/verify.sql

# 12. Forget the credentials and the link.
unset SUPABASE_DB_URL
supabase unlink || rm -rf supabase/.temp
```

`sdc-apply.log` contains SQL notices only (no credentials). Keep it with the
change record; it is the exact rollback list for `sdc_004`.

**Never run against production from this repository:**

- `supabase config push`: `supabase/config.toml` is a CI stub and would
  overwrite the project's Auth settings;
- `supabase db reset --linked`: it deletes all data;
- `supabase db pull` or `supabase migration repair`: they create or rewrite
  migration history and would diverge from upstream;
- `supabase link` while the dev project is linked in another shell (check
  `supabase/.temp/project-ref` first).

---

## 4. Dashboard settings (production)

| Where | Setting |
| --- | --- |
| Authentication → URL Configuration | Site URL `https://<inbox-subdomain>`; redirect URL `https://<inbox-subdomain>/**`. No `localhost` |
| Authentication → Sign In / Providers → Email | Confirm email **on**; secure email change **on**; minimum password length **12** |
| Authentication → Sign In / Providers | After the owner and staff exist: **Allow new users to sign up: off**. New staff are then added under Authentication → Users → Add user (auto-confirm), and join with an invitation link |
| Authentication → Rate limits | Keep the defaults |
| Data API → Settings | Exposed schemas: `public`, `graphql_public`. Do not expose `storage` or custom schemas |
| Realtime → Settings | Allow public access: **on** (the app uses RLS-filtered `postgres_changes` on public channels) |
| Storage | Expect three private buckets; do not toggle any to public |
| Project Settings → API Keys | Copy the publishable key and a secret key for `.env.local`. Legacy `anon` / `service_role` JWT keys also work with the app's supabase-js; use one pair consistently |
| Advisors → Security | Run it. Expected: `extension_in_public` (vector). Investigate anything else before go-live |
| Database → Backups | Free has none: follow the export routine in §6 |

---

## 5. `.env.local` (production values go in hosting, never in Git)

`.env*` is ignored by Git except `.env.example`. For local development
against the **dev** project, use dev values. For Hostinger, set the same names
in hPanel.

```sh
# ---- Supabase (production project, ap-south-1) ----
NEXT_PUBLIC_SUPABASE_URL=https://<PROD_REF>.supabase.co
NEXT_PUBLIC_SUPABASE_ANON_KEY=<publishable key (sb_publishable_…) or legacy anon key>
SUPABASE_SERVICE_ROLE_KEY=<secret key (sb_secret_…) or legacy service_role key — server only>

# ---- Encryption of stored Meta / AI credentials ----
ENCRYPTION_KEY=<openssl rand -hex 32>
# ENCRYPTION_KEYS=2:<new 64 hex>,1:<old 64 hex>     # only while rotating (docs/encryption-key-rotation.md)

# ---- Meta (WhatsApp Cloud API app) ----
META_APP_SECRET=<Meta app secret>
# META_APP_ID=<Meta app id>
# META_API_VERSION=v21.0

# ---- Site, locale, invitations ----
NEXT_PUBLIC_SITE_URL=https://<inbox-subdomain>
NEXT_PUBLIC_APP_LOCALE=en
ALLOWED_INVITE_HOSTS=<inbox-subdomain host, no scheme>

# ---- Scheduled work (cron: GET with header x-cron-secret) ----
AUTOMATION_CRON_SECRET=<openssl rand -hex 32>

# ---- Templates ----
# WHATSAPP_TEMPLATES_DRY_RUN=true                     # dev only

# ---- AI (external AI is off by clinic policy) ----
# AI_REQUEST_TIMEOUT_MS=30000
# AI_CONTEXT_MESSAGE_LIMIT=20
# AI_PROVIDER_ALLOWED_PRIVATE_HOSTS=

# ---- KareOps Connect ----
NEXT_PUBLIC_APP_NAME=KareOps Connect
KAREOPS_FEATURE_DEFAULTS=restricted
# KAREOPS_OPT_OUT_KEYWORDS=                           # extra words only
# KAREOPS_OPT_IN_KEYWORDS=
# KAREOPS_SEND_LEASE_MS=300000
```

`NEXT_PUBLIC_*` values are inlined at build time: build with the production
values. Only the publishable/anon key is allowed in the browser.

---

## 6. Verification

1. `verify.sql` (step 11): every row `ok = t`. It checks the SDC objects and
   the opt-in rule, RLS on every public table, no `anon` table privilege,
   `service_role` CRUD on every ordinary table, 064 grants for `authenticated`, `anon`
   functions limited to `peek_invitation`, `search_path` on every SECURITY
   DEFINER function, private buckets and no anonymous storage read policy,
   the six Realtime tables (and no SDC table), and the `auth.users` trigger.
   Where the development-only budget, consent and campaign files are present
   (`sdc_006`, `sdc_007`, `sdc_010`, `sdc_011`), it also checks their exact
   protected-table grants and their `service_role`-only and operator-only
   functions (`supabase/sdc/README.md`). Its last two rows list the project's
   event triggers, including the automatic RLS one, and which of those files
   are present (`none` in this production order).
2. `supabase migration list --linked`: local and remote columns match.
3. Security Advisor: only `extension_in_public`.
4. Application smoke test with a Meta **test** number (after deployment):
   sign up the owner; Settings → WhatsApp shows *Clinic messaging policy* with
   everything off; send a text from the inbox (one message, one reservation
   row with key `ui:<user>:…`); STOP from the test phone blocks the next send
   with `contact_opted_out`; START restores; a second browser on the same
   account sees new messages live (Realtime).
5. Anonymous probe, with the publishable key only (no user session), expected
   to fail:
   - `GET /rest/v1/contacts?select=id` → empty or 401/403, never rows;
   - `POST /rest/v1/rpc/is_account_member` → permission denied;
   - `GET /storage/v1/object/public/chat-media/<any>` → 400/404.

---

## 7. Rollback

There are no down-migrations. Choose by situation:

| Situation | Action |
| --- | --- |
| Before go-live (no patient data) and a migration failed half-way | Fix the cause, then re-run `supabase db push --linked` (it applies only versions not yet recorded) and the SDC files (idempotent). If the schema is unrecoverable, delete the **production** project in the dashboard and create it again (same settings); never use `db reset --linked` |
| `sdc_004` broke an anonymous flow | Re-grant only that function: `GRANT EXECUTE ON FUNCTION public.<signature from sdc-apply.log> TO anon;`, then report it so the allow-list in `sdc_004` is updated |
| SDC tables must go | `supabase/sdc/README.md` → Rollback (export consent first) |
| After go-live | Forward fixes only. Before any schema change: `supabase db dump --linked -f backup/schema-$(date +%F).sql` and `supabase db dump --linked --data-only -f backup/data-$(date +%F).sql` (store encrypted, outside Git), plus the weekly consent export in `docs/kareops-connect.md` §4 |
| Application problem | Redeploy the previous `sdc` commit; the schema is additive and backward compatible |

Free has no point-in-time recovery: the dumps above are the only backups.
