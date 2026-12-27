-- Accounts the platform itself uses are found by name.
ALTER TABLE accounts ADD COLUMN name text UNIQUE;
INSERT INTO accounts (name) VALUES ('platform_fee_escrow');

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

-- One row per payout status change, saved in the same transaction as the change.
CREATE TABLE webhook_events (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenants (id),
  payout_id     uuid NOT NULL REFERENCES payouts (id),
  payout_status text NOT NULL,
  version       int NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (payout_id, version)
);
