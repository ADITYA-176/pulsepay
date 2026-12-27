-- Serves the payout list (newest first, by cursor) and the last-24-hours analytics.
CREATE INDEX payouts_by_time ON payouts (tenant_id, created_at, id);
