-- ============================================================
-- KareOps Connect (SDC patch W3) — account-scoped feature policy.
--
-- Additive and idempotent. Apply AFTER every upstream migration in
-- supabase/migrations/ (see supabase/sdc/README.md). Never edit an
-- applied upstream migration; change behaviour here instead.
--
-- One optional row per account. A NULL column inherits the deployment
-- default (KAREOPS_FEATURE_DEFAULTS, "restricted" unless set to
-- "upstream"), so a missing row is never more permissive than intended.
--
-- Reads: any account member (the UI hides controls) and the service
-- role (every server-side guard reads through the service role).
-- Writes: service role only, through /api/kareops/policy after an
-- admin role check. Members can never change it directly.
-- ============================================================

CREATE TABLE IF NOT EXISTS sdc_account_policies (
  account_id UUID PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
  marketing_enabled BOOLEAN,
  outbound_media_enabled BOOLEAN,
  external_ai_enabled BOOLEAN,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_by UUID
);

ALTER TABLE sdc_account_policies ENABLE ROW LEVEL SECURITY;

-- Migration 064 grants authenticated full DML on new tables by default.
REVOKE ALL ON TABLE sdc_account_policies FROM anon, authenticated;
GRANT SELECT ON TABLE sdc_account_policies TO authenticated;
GRANT ALL ON TABLE sdc_account_policies TO service_role;

DROP POLICY IF EXISTS sdc_account_policies_select ON sdc_account_policies;
CREATE POLICY sdc_account_policies_select ON sdc_account_policies
  FOR SELECT TO authenticated
  USING (is_account_member(account_id, 'viewer'));
