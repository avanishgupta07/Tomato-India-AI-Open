
-- Improve lookup of dispatch and expiry events
-- during background worker recovery.

CREATE INDEX IF NOT EXISTS outbox_order_lookup_idx
ON outbox ((payload->>'orderId'), published_at)
WHERE kind IN ('dispatch', 'expire');

-- Improve cleanup of previously published events.

CREATE INDEX IF NOT EXISTS outbox_published_cleanup_idx
ON outbox (published_at)
WHERE published_at IS NOT NULL;
