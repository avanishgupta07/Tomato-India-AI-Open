CREATE INDEX IF NOT EXISTS
  idx_orders_ready_pickup_coordinates
ON orders (
  pickup_lat,
  pickup_lng
)
WHERE status = 'READY';