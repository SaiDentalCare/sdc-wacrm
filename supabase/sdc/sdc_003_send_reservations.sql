-- ============================================================
-- KareOps Connect (SDC patch W1) — durable send idempotency.
--
-- Additive and idempotent. Apply after sdc_002.
--
-- POST /api/v1/messages with an Idempotency-Key reserves the key HERE,
-- before anything is sent to Meta. The unique (account_id,
-- idempotency_key) constraint makes the reservation the single
-- concurrency boundary: a second request with the same key never
-- reaches Meta, it receives the stored outcome instead.
--
--   sending  reserved and owned by one request until lease_expires_at
--   sent     Meta accepted it (whatsapp_message_id set)
--   failed   definitely NOT sent (validation, policy, consent, or a
--            Meta 4xx rejection). The same key may be sent again.
--   unknown  the outcome is ambiguous (timeout, Meta 5xx, crash, an
--            expired lease). Never resent automatically; resolved by
--            reconciliation or an explicit, audited release.
--
-- messages.sdc_client_reference links the stored message to its key so
-- an `unknown` reservation can be reconciled without contacting Meta.
--
-- Access: service role only. API-key routes use the service role.
-- ============================================================

CREATE TABLE IF NOT EXISTS sdc_send_reservations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  idempotency_key TEXT NOT NULL
    CHECK (char_length(idempotency_key) BETWEEN 8 AND 200),
  request_hash TEXT NOT NULL,
  status TEXT NOT NULL
    CHECK (status IN ('sending', 'sent', 'failed', 'unknown')),
  lease_expires_at TIMESTAMPTZ,
  attempt_count INTEGER NOT NULL DEFAULT 1,
  conversation_id UUID REFERENCES conversations(id) ON DELETE SET NULL,
  contact_id UUID REFERENCES contacts(id) ON DELETE SET NULL,
  message_id UUID REFERENCES messages(id) ON DELETE SET NULL,
  whatsapp_message_id TEXT,
  contact_created BOOLEAN,
  error_code TEXT,
  error_status INTEGER,
  error_message TEXT,
  released_at TIMESTAMPTZ,
  released_by_key_id UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT sdc_send_reservations_account_key UNIQUE (account_id, idempotency_key)
);

CREATE INDEX IF NOT EXISTS idx_sdc_send_reservations_created_at
  ON sdc_send_reservations (created_at);

CREATE INDEX IF NOT EXISTS idx_sdc_send_reservations_open
  ON sdc_send_reservations (account_id, status, lease_expires_at)
  WHERE status IN ('sending', 'unknown');

ALTER TABLE sdc_send_reservations ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE sdc_send_reservations FROM anon, authenticated;
GRANT ALL ON TABLE sdc_send_reservations TO service_role;

-- Reconciliation link on the upstream table. Nullable and prefixed so
-- it cannot collide with a future upstream column; only API sends with
-- an Idempotency-Key set it.
ALTER TABLE messages ADD COLUMN IF NOT EXISTS sdc_client_reference TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_sdc_client_reference
  ON messages (conversation_id, sdc_client_reference)
  WHERE sdc_client_reference IS NOT NULL;
