-- ============================================================
-- KareOps Connect (SDC patch W7) — STOP/START consent per contact.
--
-- Additive and idempotent. Apply after sdc_001.
--
-- sdc_contact_consent holds the current state (one row per contact);
-- sdc_contact_consent_events is the append-only audit trail (who/what
-- changed it, when, and from which inbound message). Every outbound
-- send path refuses a contact whose current state is 'opted_out'.
--
-- Ordering: Meta can deliver STOP and START out of order. The setter
-- applies a change only when it is not older than the stored one, so a
-- late STOP can never undo a newer START (or the reverse). Every
-- attempt is still written to the event log.
--
-- Explicit opt-in: an opt-in is accepted only with proof of the
-- patient's explicit consent, enforced here as well as in the API:
--   inbound_keyword  the patient's own START message (its wamid);
--   api / admin      evidence_method + evidence_reference + captured_by.
--
-- Reads: account members (to explain a refused send) and the service
-- role. Writes: service role only, through sdc_set_contact_consent().
--
-- Re-runnable: it also upgrades a database where an earlier version of
-- this file (without the evidence columns) was applied.
-- ============================================================

CREATE TABLE IF NOT EXISTS sdc_contact_consent (
  account_id UUID NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  contact_id UUID NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
  -- Digits only. Lets phone-addressed sends (the dashboard broadcast)
  -- find an opt-out without a contact id.
  phone_digits TEXT,
  status TEXT NOT NULL CHECK (status IN ('opted_out', 'opted_in')),
  source TEXT NOT NULL CHECK (source IN ('inbound_keyword', 'api', 'admin')),
  keyword TEXT,
  inbound_message_id TEXT,
  changed_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (account_id, contact_id)
);

CREATE INDEX IF NOT EXISTS idx_sdc_contact_consent_opted_out_phone
  ON sdc_contact_consent (account_id, phone_digits)
  WHERE status = 'opted_out';

CREATE TABLE IF NOT EXISTS sdc_contact_consent_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  contact_id UUID NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
  status TEXT NOT NULL CHECK (status IN ('opted_out', 'opted_in')),
  source TEXT NOT NULL CHECK (source IN ('inbound_keyword', 'api', 'admin')),
  keyword TEXT,
  inbound_message_id TEXT,
  changed_at TIMESTAMPTZ NOT NULL,
  applied BOOLEAN NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_sdc_contact_consent_events_contact
  ON sdc_contact_consent_events (account_id, contact_id, created_at DESC);

-- Opt-in evidence and actor (added in Phase 2 hardening).
ALTER TABLE sdc_contact_consent
  ADD COLUMN IF NOT EXISTS evidence_method TEXT
    CHECK (evidence_method IN ('whatsapp_message', 'written_form', 'electronic_form', 'verbal_recorded')),
  ADD COLUMN IF NOT EXISTS evidence_reference TEXT
    CHECK (char_length(evidence_reference) <= 200);

ALTER TABLE sdc_contact_consent_events
  ADD COLUMN IF NOT EXISTS evidence_method TEXT
    CHECK (evidence_method IN ('whatsapp_message', 'written_form', 'electronic_form', 'verbal_recorded')),
  ADD COLUMN IF NOT EXISTS evidence_reference TEXT
    CHECK (char_length(evidence_reference) <= 200),
  ADD COLUMN IF NOT EXISTS captured_by TEXT
    CHECK (char_length(captured_by) <= 100),
  ADD COLUMN IF NOT EXISTS actor TEXT
    CHECK (char_length(actor) <= 120);

-- An applied opt-in must carry its proof. NOT VALID: rows written by an
-- earlier version are kept as they are; every new row is checked.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'sdc_contact_consent_events_explicit_opt_in'
  ) THEN
    ALTER TABLE sdc_contact_consent_events
      ADD CONSTRAINT sdc_contact_consent_events_explicit_opt_in CHECK (
        status <> 'opted_in'
        OR (source = 'inbound_keyword' AND inbound_message_id IS NOT NULL)
        OR (evidence_method IS NOT NULL AND evidence_reference IS NOT NULL AND captured_by IS NOT NULL)
      ) NOT VALID;
  END IF;
END
$$;

ALTER TABLE sdc_contact_consent ENABLE ROW LEVEL SECURITY;
ALTER TABLE sdc_contact_consent_events ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE sdc_contact_consent FROM anon, authenticated;
REVOKE ALL ON TABLE sdc_contact_consent_events FROM anon, authenticated;
GRANT SELECT ON TABLE sdc_contact_consent TO authenticated;
GRANT SELECT ON TABLE sdc_contact_consent_events TO authenticated;
GRANT ALL ON TABLE sdc_contact_consent TO service_role;
GRANT ALL ON TABLE sdc_contact_consent_events TO service_role;

DROP POLICY IF EXISTS sdc_contact_consent_select ON sdc_contact_consent;
CREATE POLICY sdc_contact_consent_select ON sdc_contact_consent
  FOR SELECT TO authenticated
  USING (is_account_member(account_id, 'viewer'));

DROP POLICY IF EXISTS sdc_contact_consent_events_select ON sdc_contact_consent_events;
CREATE POLICY sdc_contact_consent_events_select ON sdc_contact_consent_events
  FOR SELECT TO authenticated
  USING (is_account_member(account_id, 'viewer'));

-- Atomic, order-safe setter. Returns the state now in force and whether
-- this call changed it. The contact must belong to the account. An
-- opt-in without explicit evidence raises 22023 and writes nothing.
--
-- The earlier 7-argument version is dropped so only this one exists.
DROP FUNCTION IF EXISTS public.sdc_set_contact_consent(UUID, UUID, TEXT, TEXT, TEXT, TEXT, TIMESTAMPTZ);

CREATE OR REPLACE FUNCTION public.sdc_set_contact_consent(
  p_account_id UUID,
  p_contact_id UUID,
  p_status TEXT,
  p_source TEXT,
  p_keyword TEXT,
  p_inbound_message_id TEXT,
  p_changed_at TIMESTAMPTZ,
  p_evidence_method TEXT,
  p_evidence_reference TEXT,
  p_captured_by TEXT,
  p_actor TEXT
)
RETURNS TABLE (status TEXT, applied BOOLEAN)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
#variable_conflict use_column
DECLARE
  v_phone TEXT;
  v_applied BOOLEAN := FALSE;
BEGIN
  IF p_status = 'opted_in' AND NOT (
       (p_source = 'inbound_keyword' AND p_inbound_message_id IS NOT NULL)
    OR (p_evidence_method IS NOT NULL AND p_evidence_reference IS NOT NULL AND p_captured_by IS NOT NULL)
  ) THEN
    RAISE EXCEPTION 'explicit opt-in evidence required' USING ERRCODE = '22023';
  END IF;

  SELECT regexp_replace(COALESCE(c.phone, ''), '\D', '', 'g')
    INTO v_phone
    FROM contacts c
   WHERE c.id = p_contact_id AND c.account_id = p_account_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'contact not in account' USING ERRCODE = 'P0002';
  END IF;

  INSERT INTO sdc_contact_consent AS cur (
    account_id, contact_id, phone_digits, status, source, keyword,
    inbound_message_id, changed_at, evidence_method, evidence_reference,
    updated_at
  ) VALUES (
    p_account_id, p_contact_id, NULLIF(v_phone, ''), p_status, p_source,
    p_keyword, p_inbound_message_id, p_changed_at, p_evidence_method,
    p_evidence_reference, NOW()
  )
  ON CONFLICT (account_id, contact_id) DO UPDATE
    SET phone_digits = EXCLUDED.phone_digits,
        status = EXCLUDED.status,
        source = EXCLUDED.source,
        keyword = EXCLUDED.keyword,
        inbound_message_id = EXCLUDED.inbound_message_id,
        changed_at = EXCLUDED.changed_at,
        evidence_method = EXCLUDED.evidence_method,
        evidence_reference = EXCLUDED.evidence_reference,
        updated_at = NOW()
    WHERE cur.changed_at <= EXCLUDED.changed_at
  RETURNING TRUE INTO v_applied;

  v_applied := COALESCE(v_applied, FALSE);

  INSERT INTO sdc_contact_consent_events (
    account_id, contact_id, status, source, keyword, inbound_message_id,
    changed_at, applied, evidence_method, evidence_reference, captured_by,
    actor
  ) VALUES (
    p_account_id, p_contact_id, p_status, p_source, p_keyword,
    p_inbound_message_id, p_changed_at, v_applied, p_evidence_method,
    p_evidence_reference, p_captured_by, p_actor
  );

  RETURN QUERY
    SELECT cc.status, v_applied
      FROM sdc_contact_consent cc
     WHERE cc.account_id = p_account_id AND cc.contact_id = p_contact_id;
END;
$$;

REVOKE ALL ON FUNCTION public.sdc_set_contact_consent(UUID, UUID, TEXT, TEXT, TEXT, TEXT, TIMESTAMPTZ, TEXT, TEXT, TEXT, TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.sdc_set_contact_consent(UUID, UUID, TEXT, TEXT, TEXT, TEXT, TIMESTAMPTZ, TEXT, TEXT, TEXT, TEXT) FROM anon;
REVOKE ALL ON FUNCTION public.sdc_set_contact_consent(UUID, UUID, TEXT, TEXT, TEXT, TEXT, TIMESTAMPTZ, TEXT, TEXT, TEXT, TEXT) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.sdc_set_contact_consent(UUID, UUID, TEXT, TEXT, TEXT, TEXT, TIMESTAMPTZ, TEXT, TEXT, TEXT, TEXT) TO service_role;
