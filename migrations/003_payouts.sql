CREATE TABLE payouts (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id            uuid NOT NULL REFERENCES tenants (id),
  batch_id             uuid NOT NULL REFERENCES payout_batches (id),
  external_ref         text NOT NULL,
  recipient_account_id uuid NOT NULL REFERENCES accounts (id),
  amount_cents         bigint NOT NULL CHECK (amount_cents > 0),
  fee_cents            bigint NOT NULL CHECK (fee_cents >= 0),
  status               text NOT NULL CHECK (status IN ('CREATED', 'SETTLED', 'FAILED')),
  failure_reason       text,
  -- Goes up by one with every status change.
  version              int NOT NULL DEFAULT 1,
  -- From the CSV: decides which of two rows with the same external_ref is newer.
  updated_at           timestamptz NOT NULL,
  created_at           timestamptz NOT NULL DEFAULT now(),
  -- One payment per reference, so the same row can never be paid twice.
  UNIQUE (tenant_id, external_ref)
);

-- Serves the payout list (newest first, by cursor) and the last-24-hours analytics.
CREATE INDEX payouts_by_time ON payouts (tenant_id, created_at, id);

-- One row per payout status change, saved in the same transaction as the change.
CREATE TABLE webhook_events (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       uuid NOT NULL REFERENCES tenants (id),
  payout_id       uuid NOT NULL REFERENCES payouts (id),
  payout_status   text NOT NULL,
  version         int NOT NULL,
  status          text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'DELIVERED', 'DEAD')),
  attempts        int NOT NULL DEFAULT 0,
  -- When to try next. While an event is being sent this is moved ahead, so nobody else
  -- sends it, and it becomes due again by itself if the sender crashes.
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  last_error      text,
  latency_ms      int,
  delivered_at    timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (payout_id, version)
);

-- Holds only undelivered events, so it stays small as delivered ones pile up.
CREATE INDEX webhook_events_due ON webhook_events (tenant_id, next_attempt_at) WHERE status = 'PENDING';
-- For listing a tenant's events, newest first.
CREATE INDEX webhook_events_by_time ON webhook_events (tenant_id, status, created_at DESC);
