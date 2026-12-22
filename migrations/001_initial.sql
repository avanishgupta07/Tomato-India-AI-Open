CREATE TABLE IF NOT EXISTS actors (
 id uuid PRIMARY KEY, role text NOT NULL CHECK (role IN ('customer','restaurant','rider','admin')),
 email text UNIQUE, password_hash text,
 lat double precision, lng double precision,
 created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TABLE IF NOT EXISTS riders (
 id uuid PRIMARY KEY REFERENCES actors(id),
 capacity integer NOT NULL CHECK (capacity BETWEEN 1 AND 20),
 active_count integer NOT NULL DEFAULT 0 CHECK (active_count >= 0),
 reserved_count integer NOT NULL DEFAULT 0 CHECK (reserved_count >= 0),
 CHECK (active_count + reserved_count <= capacity)
);
CREATE TABLE IF NOT EXISTS orders (
 id uuid PRIMARY KEY, customer_id uuid NOT NULL REFERENCES actors(id), restaurant_id uuid NOT NULL REFERENCES actors(id),
 idempotency_key text NOT NULL, request_hash text NOT NULL,
 status text NOT NULL DEFAULT 'PLACED' CHECK (status IN ('PLACED','ACCEPTED','READY','PICKED_UP','DELIVERED','CANCELLED')),
 payment_status text NOT NULL DEFAULT 'PENDING' CHECK (payment_status IN ('PENDING','PAID','REFUND_PENDING')),
 total numeric(12,2) NOT NULL CHECK (total > 0), items jsonb NOT NULL DEFAULT '[]',
 pickup_lat double precision NOT NULL, pickup_lng double precision NOT NULL,
 delivery_lat double precision NOT NULL, delivery_lng double precision NOT NULL,
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(), updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 accepted_at timestamptz, ready_at timestamptz, picked_up_at timestamptz, delivered_at timestamptz,
 dispatch_reason text, promised_at timestamptz NOT NULL,
 UNIQUE(customer_id,idempotency_key)
);
CREATE INDEX IF NOT EXISTS orders_ready_idx ON orders(ready_at) WHERE status='READY';
CREATE INDEX IF NOT EXISTS orders_customer_idx ON orders(customer_id, created_at DESC);
CREATE TABLE IF NOT EXISTS offers (
 id uuid PRIMARY KEY, order_id uuid NOT NULL REFERENCES orders(id), rider_id uuid NOT NULL REFERENCES riders(id),
 status text NOT NULL CHECK (status IN ('PENDING','ACCEPTED','EXPIRED','CANCELLED')),
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(), expires_at timestamptz NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS offers_one_pending ON offers(order_id) WHERE status='PENDING';
CREATE INDEX IF NOT EXISTS offers_rider_idx ON offers(rider_id, expires_at) WHERE status='PENDING';
CREATE INDEX IF NOT EXISTS offers_order_idx ON offers(order_id, created_at DESC);
CREATE INDEX IF NOT EXISTS offers_expiry_idx ON offers(expires_at) WHERE status='PENDING';
CREATE TABLE IF NOT EXISTS assignments (
 order_id uuid PRIMARY KEY REFERENCES orders(id), rider_id uuid NOT NULL REFERENCES riders(id),
 offer_id uuid NOT NULL UNIQUE REFERENCES offers(id),
 assigned_at timestamptz NOT NULL DEFAULT clock_timestamp(), released_at timestamptz
);
CREATE INDEX IF NOT EXISTS assignments_rider_active ON assignments(rider_id) WHERE released_at IS NULL;
CREATE TABLE IF NOT EXISTS payment_events (
 id text PRIMARY KEY, order_id uuid NOT NULL REFERENCES orders(id), amount numeric(12,2) NOT NULL,
 processed_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TABLE IF NOT EXISTS outbox (
 id uuid PRIMARY KEY, kind text NOT NULL CHECK (kind IN ('dispatch','expire','track')),
 payload jsonb NOT NULL, run_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 published_at timestamptz, created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX IF NOT EXISTS outbox_due_idx ON outbox(run_at) WHERE published_at IS NULL;
