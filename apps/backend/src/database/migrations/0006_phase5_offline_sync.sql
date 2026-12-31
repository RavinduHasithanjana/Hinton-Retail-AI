-- Hinton Retail — Phase 5: Offline-First POS synchronization & conflict
-- reconciliation queue.
-- PostgreSQL >= 12 compatible.

CREATE TABLE sync_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations (id),
  branch_id uuid NOT NULL REFERENCES branches (id),
  device_key text NOT NULL,
  batch_id uuid NOT NULL,
  event_kind text NOT NULL DEFAULT 'offline_sale' CHECK (event_kind IN ('offline_sale')),
  idempotency_key text NOT NULL,
  local_receipt_no text NOT NULL,
  occurred_at timestamptz NOT NULL,
  payload jsonb NOT NULL,
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'applied', 'conflict', 'resolved', 'discarded')),
  conflict_code text,
  conflict_details jsonb,
  applied_invoice_id uuid REFERENCES sales_invoices (id),
  applied_invoice_no text,
  resolved_by uuid REFERENCES users (id),
  resolved_at timestamptz,
  resolution_note text,
  created_by uuid REFERENCES users (id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  -- Device-scoped idempotency key guarantees retries never double-post.
  UNIQUE (organization_id, idempotency_key)
);

CREATE INDEX sync_events_org_status_idx
  ON sync_events (organization_id, status, created_at DESC);
CREATE INDEX sync_events_org_device_idx
  ON sync_events (organization_id, device_key, created_at DESC);

ALTER TABLE sync_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE sync_events FORCE ROW LEVEL SECURITY;
CREATE POLICY sync_events_tenant ON sync_events
  USING (organization_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);

-- +migrate down
DROP TABLE IF EXISTS sync_events CASCADE;
