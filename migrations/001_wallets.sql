CREATE TABLE tenants (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name           text NOT NULL,
  webhook_url    text,
  webhook_secret text,
  created_at     timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE accounts (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  -- One wallet per tenant. NULL for payout recipients and platform accounts.
  tenant_id     uuid UNIQUE REFERENCES tenants (id),
  -- Set only for accounts the platform itself uses, which are found by name.
  name          text UNIQUE,
  balance_cents bigint NOT NULL DEFAULT 0 CHECK (balance_cents >= 0),
  created_at    timestamptz NOT NULL DEFAULT now()
);

INSERT INTO accounts (name) VALUES ('platform_fee_escrow');

CREATE TABLE transfers (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  from_account_id uuid NOT NULL REFERENCES accounts (id),
  to_account_id   uuid NOT NULL REFERENCES accounts (id),
  amount_cents    bigint NOT NULL CHECK (amount_cents > 0),
  created_at      timestamptz NOT NULL DEFAULT now(),
  CHECK (from_account_id <> to_account_id)
);

CREATE TABLE idempotency_keys (
  key             text PRIMARY KEY,
  request_hash    text NOT NULL,
  -- Both are NULL only inside the transaction that is still processing the request.
  response_status int,
  -- json, not jsonb: keeps the response exactly as it was first sent.
  response_body   json,
  created_at      timestamptz NOT NULL DEFAULT now()
);
