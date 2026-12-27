ALTER TABLE tenants
  ADD COLUMN webhook_url    text,
  ADD COLUMN webhook_secret text;

ALTER TABLE webhook_events
  ADD COLUMN status          text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'DELIVERED', 'DEAD')),
  ADD COLUMN attempts        int NOT NULL DEFAULT 0,
  -- When to try next. While an event is being sent this is moved ahead, so nobody else
  -- sends it, and it becomes due again by itself if the sender crashes.
  ADD COLUMN next_attempt_at timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN last_error      text,
  ADD COLUMN latency_ms      int,
  ADD COLUMN delivered_at    timestamptz;

-- Holds only undelivered events, so it stays small as delivered ones pile up.
CREATE INDEX webhook_events_due ON webhook_events (tenant_id, next_attempt_at) WHERE status = 'PENDING';
-- For listing a tenant's events, newest first.
CREATE INDEX webhook_events_by_time ON webhook_events (tenant_id, status, created_at DESC);
