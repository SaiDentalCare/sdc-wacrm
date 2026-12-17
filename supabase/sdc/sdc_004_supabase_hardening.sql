-- ============================================================
-- KareOps Connect — least-privilege hardening for a Supabase project
-- created with "automatic API grants" OFF and "automatic RLS" ON.
--
-- Additive and idempotent. Apply after every upstream migration and
-- after sdc_001..003. Re-run after every upstream update: it inspects
-- the catalogue, so new upstream functions are covered too.
--
-- What upstream already does on such a project (reviewed, unchanged):
--   - 064_explicit_api_grants grants authenticated CRUD and service_role
--     ALL on every public table, revokes pending_message_statuses from
--     users, narrows notifications UPDATE to read_at, and sets default
--     privileges so later tables get the same. anon gets no table grant.
--     With automatic RLS every new public table starts with RLS on, so
--     a table without policies stays closed to authenticated users.
--   - sdc_001..003 revoke the 064 defaults from their own tables and
--     grant only what is needed (members SELECT; writes via service role).
--
-- What this file adds:
--   1. anon cannot execute any public function except peek_invitation
--      (the pre-login /join/<token> page). Postgres grants EXECUTE to
--      PUBLIC by default, and Supabase also grants it to anon, so before
--      this file anon could call e.g. is_account_member, touch_presence,
--      redeem_invitation, set_member_role and transfer_account_ownership
--      over the Data API. Each of them refuses without auth.uid(), so
--      this is defence in depth, not a known exploit. authenticated and
--      service_role keep exactly the access they had.
--   2. anon holds no privilege on any public table or sequence, now or
--      for objects created later (upstream CI asserts the same).
--   3. The three media buckets stay private (upstream 069), even if an
--      older bucket migration is ever replayed.
--
-- Nothing here touches auth, realtime or storage.objects policies, and
-- no upstream migration file is modified.
-- ============================================================

-- 1. Function EXECUTE: remove PUBLIC and anon, keep everyone else.
DO $$
DECLARE
  f RECORD;
  had_authenticated BOOLEAN;
  had_service_role BOOLEAN;
BEGIN
  FOR f IN
    SELECT p.oid, p.oid::regprocedure AS signature
      FROM pg_proc p
     WHERE p.pronamespace = 'public'::regnamespace
       AND p.prokind IN ('f', 'p')
       AND pg_get_userbyid(p.proowner) = current_user
       -- extension members (pgvector lives in public) are left alone
       AND NOT EXISTS (
         SELECT 1 FROM pg_depend d
          WHERE d.classid = 'pg_proc'::regclass
            AND d.objid = p.oid
            AND d.deptype = 'e')
       -- anon-callable by design: the invitation landing page
       AND p.proname <> ALL (ARRAY['peek_invitation'])
       AND has_function_privilege('anon', p.oid, 'EXECUTE')
     ORDER BY 2
  LOOP
    had_authenticated := has_function_privilege('authenticated', f.oid, 'EXECUTE');
    had_service_role := has_function_privilege('service_role', f.oid, 'EXECUTE');

    EXECUTE format('REVOKE EXECUTE ON FUNCTION %s FROM PUBLIC, anon', f.signature);
    IF had_authenticated THEN
      EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO authenticated', f.signature);
    END IF;
    IF had_service_role THEN
      EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role', f.signature);
    END IF;

    -- Kept in the psql output: the exact list for a targeted rollback.
    RAISE NOTICE 'sdc_004: anon EXECUTE revoked on %', f.signature;
  END LOOP;
END
$$;

-- Future functions created by migrations (owner postgres) get no
-- explicit anon grant. PUBLIC still applies to them until the next run
-- of this file; verify.sql reports any such function.
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public
  REVOKE EXECUTE ON FUNCTIONS FROM anon;

-- 2. anon: no table or sequence privileges in public.
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM anon;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM anon;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public
  REVOKE ALL ON TABLES FROM anon;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public
  REVOKE ALL ON SEQUENCES FROM anon;

-- 3. Media buckets stay private (served through /api/media with signed URLs).
UPDATE storage.buckets
   SET public = FALSE
 WHERE id IN ('avatars', 'flow-media', 'chat-media')
   AND public IS DISTINCT FROM FALSE;
