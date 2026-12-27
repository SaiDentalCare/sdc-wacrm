-- KareOps Connect — read-only checks after supabase/migrations and
-- supabase/sdc/sdc_001..004, and again after each later sdc_ file.
-- Changes nothing.
--
-- Note: has_*_privilege with a list ('A,B') is true when ANY is held,
-- so "has all" checks below test each privilege separately.
--
-- Protected SDC tables (sdc_006, sdc_010, sdc_011): budget ledgers,
-- marketing consent and campaign holds change only through guarded
-- SECURITY DEFINER functions, so service_role holds exactly the grants
-- listed in protected_expected and no API role holds any other, at table
-- or column level. Every other public table keeps service_role CRUD.
-- These checks cover the files that are present: before sdc_006 (the
-- sdc_004 preflight) they pass with nothing to check, a partly present
-- file fails, and the last info row names the files found.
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
-- The intended service_role grants on each protected table, from the file that creates it.
protected_expected(relname, file, service_privs) AS (
  VALUES ('sdc_sender_budget_approvals',  'sdc_006', ARRAY['SELECT']),
         ('sdc_sender_budget_attempts',   'sdc_006', ARRAY['SELECT']),
         ('sdc_ai_budget_approvals',      'sdc_010', ARRAY['SELECT']),
         ('sdc_ai_budget_attempts',       'sdc_010', ARRAY['SELECT']),
         ('sdc_ai_assist_settings',       'sdc_010', ARRAY['SELECT', 'INSERT', 'UPDATE']),
         ('sdc_marketing_consent',        'sdc_011', ARRAY['SELECT']),
         ('sdc_marketing_consent_events', 'sdc_011', ARRAY['SELECT']),
         ('sdc_campaign_budget_holds',    'sdc_011', ARRAY['SELECT'])
),
-- Every table privilege except MAINTAIN (PostgreSQL 17 only). Column-level
-- ones also count when granted on a single column.
privilege_kinds(priv, column_level) AS (
  VALUES ('SELECT', TRUE), ('INSERT', TRUE), ('UPDATE', TRUE), ('DELETE', FALSE),
         ('TRUNCATE', FALSE), ('REFERENCES', TRUE), ('TRIGGER', FALSE)
),
api_roles(role) AS (
  VALUES ('service_role'), ('authenticated'), ('anon'), ('public')
),
-- Guarded privilege tests: never call a privilege function on the wrong kind.
table_privs AS MATERIALIZED (
  SELECT t.relname,
         t.relname IN (SELECT relname FROM protected_expected) AS protected,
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
-- Each privilege of each API role on each present protected table, against
-- the intended one. An expected grant must be table-wide; anything else must
-- be absent on every column too.
protected_grants AS MATERIALIZED (
  SELECT e.relname, r.role, k.priv,
         (r.role = 'service_role' AND k.priv = ANY (e.service_privs)) AS expected,
         CASE WHEN t.relkind IN ('r', 'p') THEN
           CASE WHEN r.role = 'service_role' AND k.priv = ANY (e.service_privs)
                  THEN has_table_privilege(r.role, t.oid, k.priv)
                WHEN k.column_level THEN has_any_column_privilege(r.role, t.oid, k.priv)
                ELSE has_table_privilege(r.role, t.oid, k.priv)
           END
         END AS held
    FROM protected_expected e
    JOIN public_tables t ON t.relname = e.relname
    CROSS JOIN privilege_kinds k
    CROSS JOIN api_roles r
),
-- The other SDC tables: no API role but service_role may hold anything,
-- except that members read account policies and WhatsApp consent.
sdc_api_grants AS MATERIALIZED (
  SELECT t.relname, r.role, k.priv,
         (r.role = 'authenticated' AND k.priv = 'SELECT'
          AND t.relname IN ('sdc_account_policies', 'sdc_contact_consent', 'sdc_contact_consent_events')) AS expected,
         CASE WHEN t.relkind IN ('r', 'p') THEN
           CASE WHEN k.column_level THEN has_any_column_privilege(r.role, t.oid, k.priv)
                ELSE has_table_privilege(r.role, t.oid, k.priv)
           END
         END AS held
    FROM public_tables t
    CROSS JOIN privilege_kinds k
    CROSS JOIN api_roles r
   WHERE t.relname LIKE 'sdc\_%' AND r.role <> 'service_role'
     AND t.relname NOT IN (SELECT relname FROM protected_expected)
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
-- The guarded functions of the budget, consent and campaign files. Operator-
-- only ones (settlement from a billing record, the consent-following
-- trigger) are executable by no API role, not even service_role.
sdc_functions_expected(sig, file, operator_only) AS (
  VALUES ('public.sdc_sender_budget_usage(text, uuid)', 'sdc_006', FALSE),
         ('public.sdc_reserve_sender_budget(text, text, uuid, text, text)', 'sdc_006', FALSE),
         ('public.sdc_observe_sender_delivery(uuid, text, uuid, text, timestamptz, text, boolean)', 'sdc_006', FALSE),
         ('public.sdc_accept_sender_attempt(uuid, text, uuid, text)', 'sdc_007', FALSE),
         ('public.sdc_release_sender_attempt(uuid, text, uuid)', 'sdc_007', FALSE),
         ('public.sdc_observe_sender_failure(uuid, text, uuid, text)', 'sdc_007', FALSE),
         ('public.sdc_settle_sender_attempt(uuid, bigint, text)', 'sdc_007', TRUE),
         ('public.sdc_ai_budget_usage(uuid, text)', 'sdc_010', FALSE),
         ('public.sdc_ai_budget_status(uuid)', 'sdc_010', FALSE),
         ('public.sdc_reserve_ai_budget(uuid, text, text, text, text, text, integer, uuid, uuid)', 'sdc_010', FALSE),
         ('public.sdc_finish_ai_attempt(uuid, uuid, text, integer, integer, text)', 'sdc_010', FALSE),
         ('public.sdc_settle_ai_attempt(uuid, bigint, bigint, text)', 'sdc_010', TRUE),
         ('public.sdc_set_marketing_consent(uuid, uuid, text, text, timestamptz, text, text, text, text)', 'sdc_011', FALSE),
         ('public.sdc_reserve_campaign_hold(text, text, uuid, uuid, bigint, bigint)', 'sdc_011', FALSE),
         ('public.sdc_reserve_campaign_send(text, text, uuid, text, uuid)', 'sdc_011', FALSE),
         ('public.sdc_release_campaign_hold(uuid, uuid, text)', 'sdc_011', FALSE),
         ('public.sdc_marketing_consent_follow_stop()', 'sdc_011', TRUE)
),
sdc_function_privs AS MATERIALIZED (
  SELECT e.sig, e.file, e.operator_only, p.oid IS NOT NULL AS present,
         CASE WHEN p.oid IS NOT NULL THEN has_function_privilege('service_role', p.oid, 'EXECUTE') END AS service_exec,
         CASE WHEN p.oid IS NOT NULL THEN
           has_function_privilege('authenticated', p.oid, 'EXECUTE')
           OR has_function_privilege('anon', p.oid, 'EXECUTE')
           OR has_function_privilege('public', p.oid, 'EXECUTE')
         END AS member_exec
    FROM sdc_functions_expected e
    LEFT JOIN pg_proc p ON p.oid = to_regprocedure(e.sig)
),
-- Each file's protected tables and guarded functions are all present or none.
sdc_file_objects AS MATERIALIZED (
  SELECT e.file, 'public.' || e.relname AS object, t.oid IS NOT NULL AS present
    FROM protected_expected e LEFT JOIN public_tables t ON t.relname = e.relname
  UNION ALL
  SELECT file, sig, present FROM sdc_function_privs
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
  SELECT 'service_role has CRUD on every public table except the protected SDC tables',
         NOT EXISTS (SELECT 1 FROM table_privs WHERE NOT protected AND service_crud IS DISTINCT FROM TRUE),
         (SELECT string_agg(relname, ', ') FROM table_privs WHERE NOT protected AND service_crud IS DISTINCT FROM TRUE)
  UNION ALL
  SELECT 'protected SDC tables: service_role exactly as intended, no other API grant (no direct writes)',
         NOT EXISTS (SELECT 1 FROM protected_grants WHERE held IS DISTINCT FROM expected),
         (SELECT string_agg(relname || ': ' || role || CASE WHEN expected THEN ' lacks ' ELSE ' has ' END || priv,
                            ', ' ORDER BY relname, role, priv)
            FROM protected_grants WHERE held IS DISTINCT FROM expected)
  UNION ALL
  SELECT 'protected SDC tables: RLS on, no policy',
         NOT EXISTS (SELECT 1 FROM protected_expected e JOIN public_tables t ON t.relname = e.relname
                      WHERE NOT t.relrowsecurity OR EXISTS (SELECT 1 FROM pg_policy p WHERE p.polrelid = t.oid)),
         (SELECT string_agg(t.relname, ', ') FROM protected_expected e JOIN public_tables t ON t.relname = e.relname
           WHERE NOT t.relrowsecurity OR EXISTS (SELECT 1 FROM pg_policy p WHERE p.polrelid = t.oid))
  UNION ALL
  SELECT 'other SDC tables: no anon, authenticated or PUBLIC grant beyond member reads',
         NOT EXISTS (SELECT 1 FROM sdc_api_grants WHERE held IS DISTINCT FROM expected),
         (SELECT string_agg(relname || ': ' || role || CASE WHEN expected THEN ' lacks ' ELSE ' has ' END || priv,
                            ', ' ORDER BY relname, role, priv)
            FROM sdc_api_grants WHERE held IS DISTINCT FROM expected)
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
  UNION ALL
  SELECT 'no sdc_ function is executable by anon, authenticated or PUBLIC',
         NOT EXISTS (SELECT 1 FROM own_functions
                      WHERE proname LIKE 'sdc\_%'
                        AND (has_function_privilege('anon', oid, 'EXECUTE')
                             OR has_function_privilege('authenticated', oid, 'EXECUTE')
                             OR has_function_privilege('public', oid, 'EXECUTE'))),
         (SELECT string_agg(f::text, ', ') FROM own_functions
           WHERE proname LIKE 'sdc\_%'
             AND (has_function_privilege('anon', oid, 'EXECUTE')
                  OR has_function_privilege('authenticated', oid, 'EXECUTE')
                  OR has_function_privilege('public', oid, 'EXECUTE')))
  UNION ALL
  SELECT 'guarded SDC budget, consent and campaign functions: service_role only',
         NOT EXISTS (SELECT 1 FROM sdc_function_privs
                      WHERE present AND NOT operator_only AND (service_exec IS DISTINCT FROM TRUE OR member_exec IS DISTINCT FROM FALSE)),
         (SELECT string_agg(sig, ', ') FROM sdc_function_privs
           WHERE present AND NOT operator_only AND (service_exec IS DISTINCT FROM TRUE OR member_exec IS DISTINCT FROM FALSE))
  UNION ALL
  SELECT 'operator-only SDC functions (settlement, consent trigger): no API role can execute',
         NOT EXISTS (SELECT 1 FROM sdc_function_privs
                      WHERE present AND operator_only AND (service_exec IS DISTINCT FROM FALSE OR member_exec IS DISTINCT FROM FALSE)),
         (SELECT string_agg(sig, ', ') FROM sdc_function_privs
           WHERE present AND operator_only AND (service_exec IS DISTINCT FROM FALSE OR member_exec IS DISTINCT FROM FALSE))
  UNION ALL
  SELECT 'budget, consent and campaign files complete (sdc_006, sdc_007, sdc_010, sdc_011: all objects or none)',
         NOT EXISTS (SELECT 1 FROM sdc_file_objects GROUP BY file HAVING bool_or(present) AND NOT bool_and(present)),
         (SELECT string_agg(file || ' lacks ' || object, ', ' ORDER BY file, object) FROM sdc_file_objects o
           WHERE NOT present AND EXISTS (SELECT 1 FROM sdc_file_objects p WHERE p.file = o.file AND p.present))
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
  FROM pg_event_trigger
UNION ALL
-- Informational: which budget, consent and campaign files the checks above
-- covered. After the whole order it must name all four.
SELECT 'info: budget, consent and campaign files present = '
       || coalesce((SELECT string_agg(file, ', ' ORDER BY file)
                      FROM (SELECT file FROM sdc_file_objects GROUP BY file HAVING bool_and(present)) f), 'none'),
       TRUE, NULL;
