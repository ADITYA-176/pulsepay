-- One row per uploaded file. The file itself is stored on disk as <id>.csv.
CREATE TABLE payout_batches (
  id             uuid PRIMARY KEY,
  tenant_id      uuid NOT NULL REFERENCES tenants (id),
  status         text NOT NULL DEFAULT 'PENDING'
                 CHECK (status IN ('PENDING', 'PROCESSING', 'COMPLETED', 'FAILED')),
  total_rows     int NOT NULL CHECK (total_rows > 0),
  processed_rows int NOT NULL DEFAULT 0,
  error_rows     int NOT NULL DEFAULT 0,
  created_at     timestamptz NOT NULL DEFAULT now(),
  started_at     timestamptz,
  finished_at    timestamptz
);

CREATE TABLE batch_row_errors (
  batch_id     uuid NOT NULL REFERENCES payout_batches (id),
  row_number   int NOT NULL,
  external_ref text,
  error        text NOT NULL,
  -- A restarted worker cannot record the same row twice.
  PRIMARY KEY (batch_id, row_number)
);
