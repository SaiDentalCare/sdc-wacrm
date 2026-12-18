-- ============================================================
-- KareOps Connect (SDC Phase 3B) — where an outgoing message came from.
--
-- messages.sdc_origin
--   NULL           every existing row; customer rows are sender_type
--                  'customer', outgoing NULL rows were sent through the
--                  Cloud API (dashboard, API, flows, broadcasts).
--   'business_app' recorded from an smb_message_echoes webhook: the
--                  business sent it from the WhatsApp Business app or a
--                  linked device (coexistence). Never sent by KareOps.
--   'cloud_api'    reserved; the application does not write it yet.
--
-- Additive and idempotent: one nullable, prefixed column (no backfill, no
-- rewrite), a CHECK, and a trigger so only the server (service_role) can
-- set it — staff inserting through the agent policy (066) cannot label
-- their own message as a phone message.
-- ============================================================

ALTER TABLE messages ADD COLUMN IF NOT EXISTS sdc_origin TEXT;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'messages_sdc_origin_check') THEN
    ALTER TABLE messages
      ADD CONSTRAINT messages_sdc_origin_check
      CHECK (sdc_origin IS NULL OR sdc_origin IN ('cloud_api', 'business_app')) NOT VALID;
  END IF;
END $$;
-- Every existing row is NULL, so validation cannot fail; it only scans.
ALTER TABLE messages VALIDATE CONSTRAINT messages_sdc_origin_check;

CREATE OR REPLACE FUNCTION public.sdc_guard_message_origin()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  IF NEW.sdc_origin IS NOT NULL AND current_user IN ('anon', 'authenticated') THEN
    RAISE EXCEPTION 'messages.sdc_origin is set by the server only' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.sdc_guard_message_origin() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS sdc_guard_message_origin ON messages;
CREATE TRIGGER sdc_guard_message_origin
  BEFORE INSERT OR UPDATE OF sdc_origin ON messages
  FOR EACH ROW EXECUTE FUNCTION public.sdc_guard_message_origin();
