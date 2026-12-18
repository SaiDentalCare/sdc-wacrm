-- KareOps Connect — read-only checks after supabase/migrations and
-- supabase/sdc/sdc_001..004. Changes nothing.
--
-- Note: has_*_privilege with a list ('A,B') is true when ANY is held,
-- so "has all" checks below test each privilege separately.
--
-- Evaluation-order safety: PostgreSQL may evaluate WHERE conditions in
-- any order and may push them into a scan of all of pg_class. Calling
-- has_sequence_privilege() on an index (e.g. auth.saml_providers_pkey)
-- raises 42809. So every privilege call on a catalogue row sits behind a
-- CASE that tests the object kind first (CASE evaluates in order), and
-- the object lists are MATERIALIZED CTEs that already contain only the
-- right kind in the right schema.
--
-- Every row must say ok = true. `detail` names what failed. An ERROR
-- (rather than a false row) means an object is missing entirely: a file
-- was not applied.

WITH
public_tables AS MATERIALIZED (
  SELECT c.oid, c.oid::regclass AS t, c.relname, c.relkind, c.relrowsecurity
    FROM pg_class c
   WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p')
),
public_sequences AS MATERIALIZED (
  SELECT c.oid, c.relname, c.relkind
    FROM pg_class c
   WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'S'
),
-- Guarded privilege tests: never call a privilege function on the wrong kind.
table_privs AS MATERIALIZED (
  SELECT t.relname,
         CASE WHEN t.relkind IN ('r', 'p') THEN
           has_table_privilege('anon', t.oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
         END AS anon_any,
         CASE WHEN t.relkind IN ('r', 'p') THEN
           has_table_privilege('service_role', t.oid, 'SELECT')
           AND has_table_privilege('service_role', t.oid, 'INSERT')
           AND has_table_privilege('service_role', t.oid, 'UPDATE')
           AND has_table_privilege('service_role', t.oid, 'DELETE')
         END AS service_crud
    FROM public_tables t
),
sequence_privs AS MATERIALIZED (
  SELECT s.relname,
         CASE WHEN s.relkind = 'S' THEN has_sequence_privilege('authenticated', s.oid, 'USAGE') END AS auth_usage,
         CASE WHEN s.relkind = 'S' THEN has_sequence_privilege('service_role', s.oid, 'USAGE') END AS service_usage,
         CASE WHEN s.relkind = 'S' THEN has_sequence_privilege('anon', s.oid, 'USAGE,SELECT,UPDATE') END AS anon_any
    FROM public_sequences s
),
own_functions AS MATERIALIZED (
  SELECT p.oid, p.oid::regprocedure AS f, p.proname, p.prosecdef, p.proconfig
    FROM pg_proc p
   WHERE p.pronamespace = 'public'::regnamespace
     AND p.prokind IN ('f', 'p')
     AND NOT EXISTS (SELECT 1 FROM pg_depend d
                      WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e')
),
realtime_expected(relname) AS (
  VALUES ('messages'), ('conversations'), ('message_reactions'), ('flow_runs'),
         ('notifications'), ('member_presence')
),
published AS MATERIALIZED (
  SELECT pt.tablename::text AS relname, c.oid, c.relkind
    FROM pg_publication_tables pt
    JOIN pg_class c
      ON c.relname = pt.tablename AND c.relnamespace = 'public'::regnamespace
   WHERE pt.pubname = 'supabase_realtime' AND pt.schemaname = 'public'
),
checks(item, ok, detail) AS (
  -- ---- SDC objects --------------------------------------------------
  SELECT 'SDC tables exist',
         to_regclass('public.sdc_account_policies') IS NOT NULL
     AND to_regclass('public.sdc_contact_consent') IS NOT NULL
     AND to_regclass('public.sdc_contact_consent_events') IS NOT NULL
     AND to_regclass('public.sdc_send_reservations') IS NOT NULL, NULL
  UNION ALL
  SELECT 'messages.sdc_client_reference + unique index',
         EXISTS (SELECT 1 FROM information_schema.columns
                  WHERE table_schema = 'public' AND table_name = 'messages'
                    AND column_name = 'sdc_client_reference')
     AND to_regclass('public.idx_messages_sdc_client_reference') IS NOT NULL, NULL
  UNION ALL
  SELECT 'messages.sdc_origin + check + server-only trigger (sdc_005)',
         EXISTS (SELECT 1 FROM information_schema.columns
                  WHERE table_schema = 'public' AND table_name = 'messages'
                    AND column_name = 'sdc_origin')
     AND EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'messages_sdc_origin_check' AND convalidated)
     AND EXISTS (SELECT 1 FROM pg_trigger
                  WHERE tgrelid = 'public.messages'::regclass AND tgname = 'sdc_guard_message_origin' AND NOT tgisinternal), NULL
  UNION ALL
  SELECT 'consent evidence columns',
         (SELECT count(*) = 4 FROM information_schema.columns
           WHERE table_schema = 'public' AND table_name = 'sdc_contact_consent_events'
             AND column_name IN ('evidence_method', 'evidence_reference', 'captured_by', 'actor')), NULL
  UNION ALL
  SELECT 'explicit opt-in constraint',
         EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'sdc_contact_consent_events_explicit_opt_in'), NULL
  UNION ALL
  SELECT 'sdc_set_contact_consent: one 11-arg version, service_role only',
         (SELECT count(*) = 1 AND bool_and(pronargs = 11) FROM pg_proc
           WHERE proname = 'sdc_set_contact_consent' AND pronamespace = 'public'::regnamespace)
     AND NOT has_function_privilege('anon', 'public.sdc_set_contact_consent(uuid, uuid, text, text, text, text, timestamptz, text, text, text, text)', 'EXECUTE')
     AND NOT has_function_privilege('authenticated', 'public.sdc_set_contact_consent(uuid, uuid, text, text, text, text, timestamptz, text, text, text, text)', 'EXECUTE')
     AND has_function_privilege('service_role', 'public.sdc_set_contact_consent(uuid, uuid, text, text, text, text, timestamptz, text, text, text, text)', 'EXECUTE'), NULL
  UNION ALL
  SELECT 'SDC tables: members read-only, reservations hidden, service_role full',
         has_table_privilege('authenticated', 'public.sdc_account_policies', 'SELECT')
     AND NOT has_table_privilege('authenticated', 'public.sdc_account_policies', 'INSERT,UPDATE,DELETE')
     AND has_table_privilege('authenticated', 'public.sdc_contact_consent', 'SELECT')
     AND NOT has_table_privilege('authenticated', 'public.sdc_contact_consent', 'INSERT,UPDATE,DELETE')
     AND NOT has_table_privilege('authenticated', 'public.sdc_contact_consent_events', 'INSERT,UPDATE,DELETE')
     AND NOT has_table_privilege('authenticated', 'public.sdc_send_reservations', 'SELECT,INSERT,UPDATE,DELETE')
     AND has_table_privilege('service_role', 'public.sdc_send_reservations', 'SELECT')
     AND has_table_privilege('service_role', 'public.sdc_send_reservations', 'INSERT')
     AND has_table_privilege('service_role', 'public.sdc_send_reservations', 'UPDATE')
     AND has_table_privilege('service_role', 'public.sdc_send_reservations', 'DELETE'), NULL
  -- ---- RLS and table grants -----------------------------------------
  UNION ALL
  SELECT 'RLS enabled on every public table',
         NOT EXISTS (SELECT 1 FROM public_tables WHERE NOT relrowsecurity),
         (SELECT string_agg(relname, ', ') FROM public_tables WHERE NOT relrowsecurity)
  UNION ALL
  SELECT 'anon has no privilege on any public table',
         NOT EXISTS (SELECT 1 FROM table_privs WHERE anon_any IS DISTINCT FROM FALSE),
         (SELECT string_agg(relname, ', ') FROM table_privs WHERE anon_any IS DISTINCT FROM FALSE)
  UNION ALL
  SELECT 'service_role has CRUD on every public table',
         NOT EXISTS (SELECT 1 FROM table_privs WHERE service_crud IS DISTINCT FROM TRUE),
         (SELECT string_agg(relname, ', ') FROM table_privs WHERE service_crud IS DISTINCT FROM TRUE)
  UNION ALL
  SELECT 'authenticated can read app tables (064 applied)',
         has_table_privilege('authenticated', 'public.conversations', 'SELECT')
     AND has_table_privilege('authenticated', 'public.contacts', 'SELECT')
     AND has_table_privilege('authenticated', 'public.contacts', 'INSERT')
     AND has_table_privilege('authenticated', 'public.contacts', 'UPDATE')
     AND has_table_privilege('authenticated', 'public.contacts', 'DELETE')
     AND has_table_privilege('authenticated', 'public.messages', 'SELECT')
     AND has_table_privilege('authenticated', 'public.messages', 'INSERT')
     AND NOT has_table_privilege('authenticated', 'public.messages', 'UPDATE')
     AND NOT has_table_privilege('authenticated', 'public.pending_message_statuses', 'SELECT'), NULL
  UNION ALL
  SELECT 'authenticated and service_role can use every public sequence (064 applied)',
         NOT EXISTS (SELECT 1 FROM sequence_privs
                      WHERE auth_usage IS DISTINCT FROM TRUE OR service_usage IS DISTINCT FROM TRUE),
         (SELECT string_agg(relname, ', ') FROM sequence_privs
           WHERE auth_usage IS DISTINCT FROM TRUE OR service_usage IS DISTINCT FROM TRUE)
  UNION ALL
  SELECT 'anon has no privilege on any public sequence',
         NOT EXISTS (SELECT 1 FROM sequence_privs WHERE anon_any IS DISTINCT FROM FALSE),
         (SELECT string_agg(relname, ', ') FROM sequence_privs WHERE anon_any IS DISTINCT FROM FALSE)
  -- ---- functions ----------------------------------------------------
  UNION ALL
  SELECT 'anon can execute only peek_invitation',
         NOT EXISTS (SELECT 1 FROM own_functions
                      WHERE proname <> 'peek_invitation' AND has_function_privilege('anon', oid, 'EXECUTE')),
         (SELECT string_agg(f::text, ', ') FROM own_functions
           WHERE proname <> 'peek_invitation' AND has_function_privilege('anon', oid, 'EXECUTE'))
  UNION ALL
  SELECT 'every SECURITY DEFINER function pins search_path',
         NOT EXISTS (SELECT 1 FROM own_functions
                      WHERE prosecdef AND NOT EXISTS (
                        SELECT 1 FROM unnest(coalesce(proconfig, '{}')) c WHERE c LIKE 'search_path=%')),
         (SELECT string_agg(f::text, ', ') FROM own_functions
           WHERE prosecdef AND NOT EXISTS (
             SELECT 1 FROM unnest(coalesce(proconfig, '{}')) c WHERE c LIKE 'search_path=%'))
  UNION ALL
  SELECT 'authenticated keeps the RPCs the app calls',
         has_function_privilege('authenticated', 'public.is_account_member(uuid, public.account_role_enum)', 'EXECUTE')
     AND has_function_privilege('authenticated', 'public.touch_presence(text)', 'EXECUTE')
     AND has_function_privilege('authenticated', 'public.redeem_invitation(text)', 'EXECUTE')
     AND has_function_privilege('authenticated', 'public.dashboard_overview(integer, text)', 'EXECUTE'), NULL
  -- ---- storage ------------------------------------------------------
  UNION ALL
  SELECT 'media buckets exist and are private',
         (SELECT count(*) = 3 AND bool_and(NOT public) FROM storage.buckets
           WHERE id IN ('avatars', 'flow-media', 'chat-media')),
         (SELECT string_agg(id || '=' || public::text, ', ') FROM storage.buckets)
  UNION ALL
  SELECT 'no public bucket at all',
         NOT EXISTS (SELECT 1 FROM storage.buckets WHERE public),
         (SELECT string_agg(id, ', ') FROM storage.buckets WHERE public)
  UNION ALL
  SELECT 'no anonymous read policy on storage.objects',
         NOT EXISTS (SELECT 1 FROM pg_policies
                      WHERE schemaname = 'storage' AND tablename = 'objects' AND cmd IN ('SELECT', 'ALL')
                        AND ('anon' = ANY (roles) OR 'public' = ANY (roles))),
         (SELECT string_agg(policyname, ', ') FROM pg_policies
           WHERE schemaname = 'storage' AND tablename = 'objects' AND cmd IN ('SELECT', 'ALL')
             AND ('anon' = ANY (roles) OR 'public' = ANY (roles)))
  -- ---- realtime -----------------------------------------------------
  UNION ALL
  SELECT 'realtime publishes the six app tables',
         NOT EXISTS (SELECT relname FROM realtime_expected EXCEPT SELECT relname FROM published),
         (SELECT string_agg(relname, ', ') FROM (SELECT relname FROM realtime_expected EXCEPT SELECT relname FROM published) m)
  UNION ALL
  SELECT 'realtime publishes no SDC table',
         NOT EXISTS (SELECT 1 FROM published WHERE relname LIKE 'sdc\_%'), NULL
  UNION ALL
  SELECT 'authenticated can read every published table',
         NOT EXISTS (SELECT 1 FROM published p
                      WHERE CASE WHEN p.relkind IN ('r', 'p')
                                 THEN NOT has_table_privilege('authenticated', p.oid, 'SELECT')
                                 ELSE TRUE END), NULL
  -- ---- auth -----------------------------------------------------------
  UNION ALL
  SELECT 'new-user trigger on auth.users',
         EXISTS (SELECT 1 FROM pg_trigger
                  WHERE tgrelid = 'auth.users'::regclass AND tgname = 'on_auth_user_created' AND NOT tgisinternal), NULL
)
SELECT item, ok, detail FROM checks
UNION ALL
-- Informational: the project's automatic-RLS event trigger(s).
SELECT 'info: event triggers = ' || coalesce(string_agg(evtname || ' (' || evtevent || ')', ', '), 'none'), TRUE, NULL
  FROM pg_event_trigger;
