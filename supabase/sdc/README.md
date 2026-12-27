# KareOps Connect SQL (`supabase/sdc/`)

Additive, idempotent SQL for the SDC integration branch. It lives outside
`supabase/migrations/` on purpose:

- upstream keeps numbering `supabase/migrations/NNN_*.sql`; our files never
  collide with or reorder them, and upstream CI keeps replaying only its own;
- every statement is `IF NOT EXISTS` / `CREATE OR REPLACE` / `DROP POLICY IF
  EXISTS`, so re-running a file after an upstream update is safe;
- nothing here edits an upstream table except two nullable, prefixed columns
  (`messages.sdc_client_reference` with its partial unique index, and
  `messages.sdc_origin` with its CHECK and guard trigger).

## Order

1. Every upstream migration in `supabase/migrations/`, in filename order.
2. `sdc_001_account_policies.sql` — clinic feature policy (W3).
3. `sdc_002_contact_consent.sql` — STOP/START consent and its audit log (W7).
4. `sdc_003_send_reservations.sql` — durable send idempotency (W1).
5. `sdc_004_supabase_hardening.sql` — least privilege for projects with
   automatic API grants off and automatic RLS on: no `anon` EXECUTE except
   `peek_invitation`, no `anon` table privileges, private media buckets.
   See `docs/kareops-supabase-production.md`.
6. `sdc_005_message_origin.sql` — `messages.sdc_origin`, which marks messages
   recorded from WhatsApp Business app echoes (Phase 3B). Nullable, no backfill.
7. `sdc_006_sender_budget.sql` — the sender-wide live budget (Phase 8E).
   Development project only, for the controlled live sender, after a backup and
   approval. Not part of the production order.
8. `sdc_007_template_budget.sql` — template, welcome and reminder budget
   features, the template ceiling, release and settlement (Phases 9B.2, 9C and
   9D). Development only, after `sdc_006`, under the same approval. Additive and
   idempotent. Validate 7 and 8 first with
   `SDC_TEST_PG_SOCKET=<private-disposable-socket> node --test supabase/sdc/sender-budget.test.mjs`.
9. `sdc_008_workflow_runtime.sql` — published workflow versions, the emergency
   pause, workflow events and runs (Phase 9E) and Meta Flow definitions,
   sessions and response history (Phase 9F). Development only, after `sdc_003`,
   under the same approval. Additive; service role only.
10. `sdc_009_automation_budget.sql` — `automation`, `automation_template` and
   `meta_flow` sender-budget features (the template ceiling applies to
   `automation_template`). Development only, after `sdc_007`. Validate with the
   same disposable-socket test as 7 and 8.
11. `sdc_010_ai_budget.sql` — guarded AI drafts (Phase 9G): operator-approved
   provider, model, prices, token limits and daily/monthly token and spend caps,
   atomic reservations with release, unknown-outcome holds and operator
   settlement, the account feature switches and emergency pause, and approved
   clinic knowledge. Independent of the sender budget. Development only, after
   the upstream AI migrations and `sdc_001`. Validate with
   `SDC_TEST_PG_SOCKET=<private-disposable-socket> node --test supabase/sdc/ai-budget.test.mjs`.

Re-run 2–6 (in order) after applying any new upstream migration, and after
pulling a new version of this branch. Re-running also upgrades an older SDC
schema: `sdc_002` adds the opt-in evidence columns and constraint and
replaces the 7-argument `sdc_set_contact_consent` with the 11-argument one.
Deploy the matching application version at the same time: the new code
calls the 11-argument function.

Then run `verify.sql` (read-only). Every row must be `true`; an error means
a file was not applied.

The application refuses to send (consent cannot be verified) and treats the
account as restricted (policy cannot be read) until these are applied. That
is deliberate: patient consent and clinic policy must never fail open.

## Applying

Production: follow `docs/kareops-supabase-production.md` (exact, ordered
commands). Otherwise: Supabase dashboard → SQL Editor → paste each file in
order → Run. Or, with the database connection string:

```sh
psql "$SUPABASE_DB_URL" -v ON_ERROR_STOP=1 -f supabase/sdc/sdc_001_account_policies.sql
psql "$SUPABASE_DB_URL" -v ON_ERROR_STOP=1 -f supabase/sdc/sdc_002_contact_consent.sql
psql "$SUPABASE_DB_URL" -v ON_ERROR_STOP=1 -f supabase/sdc/sdc_003_send_reservations.sql
psql "$SUPABASE_DB_URL" -v ON_ERROR_STOP=1 -f supabase/sdc/sdc_004_supabase_hardening.sql
psql "$SUPABASE_DB_URL" -v ON_ERROR_STOP=1 -f supabase/sdc/sdc_005_message_origin.sql
psql "$SUPABASE_DB_URL" -v ON_ERROR_STOP=1 -f supabase/sdc/verify.sql
```

## Local stack (Docker + Supabase CLI)

For development without a cloud project. Nothing here touches a hosted
database. Needs Docker Desktop running and the Supabase CLI (CI pins 2.113.0;
`brew install supabase/tap/supabase`). Run from the repository root.

1. Allow local sign-in. `supabase/config.toml` exists only for CI and has no
   `[auth]` section; add this locally and do not commit it:

   ```toml
   [auth]
   site_url = "http://localhost:3000"
   additional_redirect_urls = ["http://localhost:3000/**"]
   ```

2. Start the stack and replay every upstream migration from scratch:

   ```sh
   supabase start
   supabase db reset --local --no-seed
   ```

3. Apply the SDC SQL in order, then verify. This uses the `psql` inside the
   database container, as CI does, so no local `psql` is needed:

   ```sh
   db=$(docker ps --filter name=supabase_db_ --format '{{.Names}}' | head -n 1)
   for f in supabase/sdc/sdc_001_account_policies.sql \
            supabase/sdc/sdc_002_contact_consent.sql \
            supabase/sdc/sdc_003_send_reservations.sql \
            supabase/sdc/sdc_004_supabase_hardening.sql \
            supabase/sdc/sdc_005_message_origin.sql \
            supabase/sdc/verify.sql; do
     docker exec -i "$db" psql -U postgres -d postgres -v ON_ERROR_STOP=1 < "$f" || break
   done
   ```

   `supabase db reset` drops everything, the SDC tables included: repeat
   step 3 after every reset.

4. Point the app at the stack. `supabase status -o env` prints `API_URL`,
   `ANON_KEY` and `SERVICE_ROLE_KEY`. Put them in `.env.local` (never commit
   it):

   ```sh
   NEXT_PUBLIC_SUPABASE_URL=http://127.0.0.1:54321
   NEXT_PUBLIC_SUPABASE_ANON_KEY=<ANON_KEY>
   SUPABASE_SERVICE_ROLE_KEY=<SERVICE_ROLE_KEY>
   ENCRYPTION_KEY=<output of: openssl rand -hex 32>
   META_APP_SECRET=<dev app secret, or any placeholder until Meta is connected>
   NEXT_PUBLIC_SITE_URL=http://localhost:3000
   NEXT_PUBLIC_APP_LOCALE=en
   KAREOPS_FEATURE_DEFAULTS=restricted
   WHATSAPP_TEMPLATES_DRY_RUN=true
   ```

5. `npm run dev`, sign up at http://localhost:3000 (local mail is caught by
   the CLI's mail viewer, URL in `supabase status`), and connect only a Meta
   **test** number.

Stop with `supabase stop` (keeps data) or `supabase stop --no-backup`
(discards it).

## Rollback

`sdc_004` only removes privileges from `anon` and PUBLIC (re-granting
`authenticated` and `service_role` what they had). Its output lists each
function it changed; to undo one:
`GRANT EXECUTE ON FUNCTION public.<signature> TO anon;`.

The tables are additive. To remove KareOps Connect from a database, deploy
the upstream application first (it never reads these objects), then:

```sql
drop table if exists sdc_send_reservations;
drop index if exists idx_messages_sdc_client_reference;
alter table messages drop column if exists sdc_client_reference;
drop function if exists public.sdc_set_contact_consent(uuid, uuid, text, text, text, text, timestamptz, text, text, text, text);
drop function if exists public.sdc_set_contact_consent(uuid, uuid, text, text, text, text, timestamptz);
drop table if exists sdc_contact_consent_events;
drop table if exists sdc_contact_consent;
drop table if exists sdc_account_policies;
```

Dropping consent tables deletes patient opt-out history: export it first.
