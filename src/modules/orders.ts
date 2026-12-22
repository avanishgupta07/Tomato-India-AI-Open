
import type { FastifyInstance } from 'fastify';
import { randomUUID } from 'node:crypto';

import { pool, transaction, event } from '../infra/db.ts';
import type { Tx } from '../infra/db.ts';

import {
  point,
  cents,
  hashBody,
  legalTransition,
  statuses
} from '../domain.ts';

import type { Principal, Status } from '../domain.ts';
import { fail, requireId } from '../errors.ts';

import {
  principal,
  authenticate,
  bearer,
  idParam,
  locationSchema
} from './auth.ts';

// Order database record
export type OrderRow = {
  id: string;
  customer_id: string;
  restaurant_id: string;
  status: Status;
  payment_status: string;
  total: string;
  items: unknown;
  pickup_lat: number;
  pickup_lng: number;
  delivery_lat: number;
  delivery_lng: number;
  created_at: Date;
  updated_at: Date;
  accepted_at: Date | null;
  ready_at: Date | null;
  picked_up_at: Date | null;
  delivered_at: Date | null;
  promised_at: Date;
  dispatch_reason: string | null;
  request_hash: string;
  idempotency_key: string;
  rider_id?: string | null;
};

// Convert database record into a safe API response
export function orderJson(o: OrderRow) {
  const {
    request_hash,
    idempotency_key,
    ...safe
  } = o;

  return {
    ...safe,
    total: Number(o.total),
    rider_id: o.rider_id ?? null,

    pickup: {
      lat: o.pickup_lat,
      lng: o.pickup_lng
    },

    delivery: {
      lat: o.delivery_lat,
      lng: o.delivery_lng
    }
  };
}

// Check resource ownership
export function canRead(o: OrderRow, p: Principal) {
  return (
    p.role === 'admin' ||
    (p.role === 'customer' && o.customer_id === p.sub) ||
    (p.role === 'restaurant' && o.restaurant_id === p.sub) ||
    (p.role === 'rider' && o.rider_id === p.sub)
  );
}

// Fetch order without locking
export async function fetchOrder(
  id: string,
  p?: Principal
): Promise<OrderRow> {

  const o = (
    await pool.query(
      `SELECT o.*, a.rider_id
       FROM orders o
       LEFT JOIN assignments a ON a.order_id = o.id
       WHERE o.id = $1`,
      [id]
    )
  ).rows[0] as OrderRow | undefined;

  if (!o) {
    fail(404, 'ORDER_NOT_FOUND', 'Order not found');
  }

  if (p && !canRead(o, p)) {
    fail(403, 'FORBIDDEN', 'Not authorized for this order');
  }

  return o;
}

// Lock an order before performing state mutations
export async function lockedOrder(
  c: Tx,
  id: string
): Promise<OrderRow> {

  const o = (
    await c.query(
      'SELECT * FROM orders WHERE id = $1 FOR UPDATE',
      [id]
    )
  ).rows[0] as OrderRow | undefined;

  if (!o) {
    fail(404, 'ORDER_NOT_FOUND', 'Order not found');
  }

  o.rider_id = (
    await c.query(
      'SELECT rider_id FROM assignments WHERE order_id = $1',
      [id]
    )
  ).rows[0]?.rider_id ?? null;

  return o;
}

// Validate ownership, role, payment and legal transition
function validateTransition(
  o: OrderRow,
  to: Status,
  p: Principal
) {

  if (!canRead(o, p)) {
    fail(403, 'FORBIDDEN', 'Not authorized for this order');
  }

  // Only restaurant or admin can accept or ready an order
  if (
    (to === 'ACCEPTED' || to === 'READY') &&
    !['restaurant', 'admin'].includes(p.role)
  ) {
    fail(
      403,
      'FORBIDDEN',
      'Only a restaurant or admin can perform this transition'
    );
  }

  // Only assigned rider or admin can pick up or deliver
  if (
    (to === 'PICKED_UP' || to === 'DELIVERED') &&
    !['rider', 'admin'].includes(p.role)
  ) {
    fail(
      403,
      'FORBIDDEN',
      'Only an assigned rider or admin can perform this transition'
    );
  }

  if (to === 'CANCELLED' && p.role === 'rider') {
    fail(
      403,
      'FORBIDDEN',
      'Riders cannot cancel orders'
    );
  }

  // Payment must succeed before restaurant acceptance
  if (
    o.status === 'PLACED' &&
    to === 'ACCEPTED' &&
    o.payment_status !== 'PAID'
  ) {
    fail(
      409,
      'PAYMENT_REQUIRED',
      'Payment must be completed before order acceptance'
    );
  }

  // Pickup and delivery require a confirmed assignment
  if (
    (
      (o.status === 'READY' && to === 'PICKED_UP') ||
      (o.status === 'PICKED_UP' && to === 'DELIVERED')
    ) &&
    !o.rider_id
  ) {
    fail(
      409,
      'RIDER_NOT_ASSIGNED',
      'A confirmed rider assignment is required'
    );
  }

  // Preserve the central domain state machine
  if (
    !legalTransition(
      o.status,
      to,
      p.role,
      o.payment_status === 'PAID',
      !!o.rider_id
    )
  ) {
    fail(
      409,
      'ILLEGAL_TRANSITION',
      'Cannot transition from ' + o.status + ' to ' + to
    );
  }
}

// Release rider capacity when an order is cancelled or delivered.
// Always acquire order lock before rider lock.
async function cancelOrRelease(
  c: Tx,
  o: OrderRow,
  cancel: boolean
) {

  if (cancel) {

    const pending = (
      await c.query(
        `SELECT id, rider_id
         FROM offers
         WHERE order_id = $1
         AND status = 'PENDING'`,
        [o.id]
      )
    ).rows[0];

    if (pending) {
      await c.query(
        'SELECT id FROM riders WHERE id = $1 FOR UPDATE',
        [pending.rider_id]
      );

      await c.query(
        "UPDATE offers SET status = 'CANCELLED' WHERE id = $1",
        [pending.id]
      );

      await c.query(
        `UPDATE riders
         SET reserved_count = reserved_count - 1
         WHERE id = $1`,
        [pending.rider_id]
      );
    }
  }

  if (o.rider_id) {

    await c.query(
      'SELECT id FROM riders WHERE id = $1 FOR UPDATE',
      [o.rider_id]
    );

    const released = await c.query(
      `UPDATE assignments
       SET released_at = clock_timestamp()
       WHERE order_id = $1
       AND released_at IS NULL
       RETURNING rider_id`,
      [o.id]
    );

    if (released.rowCount) {
      await c.query(
        `UPDATE riders
         SET active_count = active_count - 1
         WHERE id = $1`,
        [o.rider_id]
      );
    }
  }
}

// Order request validation schema
const createSchema = {
  type: 'object',

  properties: {
    restaurant_id: { type: 'string' },
    restaurantId: { type: 'string' },

    total: {
      type: 'number',
      exclusiveMinimum: 0
    },

    items: {
      type: 'array',
      maxItems: 100,
      items: {
        type: 'object',
        additionalProperties: true
      }
    },

    pickup: locationSchema,
    pickup_location: locationSchema,
    restaurant_location: locationSchema,

    delivery: locationSchema,
    dropoff: locationSchema,
    delivery_location: locationSchema,
    dropoff_location: locationSchema,

    pickup_lat: { type: 'number' },
    pickup_lng: { type: 'number' },

    delivery_lat: { type: 'number' },
    delivery_lng: { type: 'number' },

    dropoff_lat: { type: 'number' },
    dropoff_lng: { type: 'number' },

    deliveryLat: { type: 'number' },
    deliveryLng: { type: 'number' },

    pickupLat: { type: 'number' },
    pickupLng: { type: 'number' },

    total_amount: { type: 'number' },
    delivery_address: {}
  },

  additionalProperties: true
};

// Accept supported coordinate formats
function readCoords(
  b: any,
  names: string[],
  pairs: string[][]
) {

  for (const n of names) {
    if (b[n] !== undefined) {
      return point(b[n]);
    }
  }

  for (const [lat, lng] of pairs) {
    if (
      b[lat] !== undefined ||
      b[lng] !== undefined
    ) {
      return point({
        lat: b[lat],
        lng: b[lng]
      });
    }
  }

  return null;
}

// Register order APIs
export async function registerOrders(app: FastifyInstance) {

  // Create an order with idempotency protection
  app.post(
    '/api/orders',
    {
      preHandler: authenticate,

      schema: {
        tags: ['Orders'],
        security: bearer,

        headers: {
          type: 'object',
          required: ['idempotency-key'],

          properties: {
            'idempotency-key': {
              type: 'string',
              minLength: 1,
              maxLength: 200
            }
          }
        },

        body: createSchema
      }
    },

    async (req, reply) => {

      const p = principal(req, 'customer');
      const b = req.body as any;

      // Explicitly validate the idempotency header
      const header = req.headers['idempotency-key'];

      if (typeof header !== 'string') {
        fail(
          400,
          'INVALID_IDEMPOTENCY_KEY',
          'Idempotency-Key is required'
        );
      }

      const idempotency = header.trim();

      if (!idempotency || idempotency.length > 200) {
        fail(
          400,
          'INVALID_IDEMPOTENCY_KEY',
          'Invalid Idempotency-Key'
        );
      }

      const restaurantId = requireId(
        b.restaurant_id ?? b.restaurantId
      );

      const pickup = readCoords(
        b,
        [
          'pickup',
          'pickup_location',
          'restaurant_location',
          'pickupLocation'
        ],
        [
          ['pickup_lat', 'pickup_lng'],
          ['pickupLat', 'pickupLng'],
          ['restaurant_lat', 'restaurant_lng']
        ]
      );

      const delivery = readCoords(
        b,
        [
          'delivery',
          'dropoff',
          'delivery_location',
          'dropoff_location',
          'deliveryLocation',
          'dropoffLocation',
          'customer_location'
        ],
        [
          ['delivery_lat', 'delivery_lng'],
          ['dropoff_lat', 'dropoff_lng'],
          ['deliveryLat', 'deliveryLng'],
          ['dropoffLat', 'dropoffLng'],
          ['customer_lat', 'customer_lng']
        ]
      ) ?? (
        b.delivery_address &&
        typeof b.delivery_address === 'object' &&
        'lat' in b.delivery_address
          ? point(b.delivery_address)
          : null
      );

      if (!delivery) {
        fail(
          400,
          'DELIVERY_REQUIRED',
          'Delivery coordinates are required'
        );
      }

      // Validate item prices and quantities
      const items = b.items ?? [];

      let sum = 0;
      let priced = items.length > 0;

      for (const item of items) {

        const price =
          item.price ??
          item.unit_price ??
          item.unitPrice;

        const quantity =
          item.quantity ??
          item.qty ??
          1;

        if (
          !Number.isInteger(quantity) ||
          quantity < 1 ||
          quantity > 1000
        ) {
          fail(400, 'INVALID_ITEM', 'Invalid item quantity');
        }

        if (price === undefined) {
          priced = false;
          continue;
        }

        sum += cents(price) * quantity;
      }

      const total = cents(
        b.total ??
        b.total_amount ??
        b.totalAmount ??
        (priced ? sum / 100 : undefined)
      );

      if (priced && sum !== total) {
        fail(
          400,
          'AMOUNT_MISMATCH',
          'Total must match priced items'
        );
      }

      // Verify restaurant exists
      const actor = (
        await pool.query(
          `SELECT lat, lng FROM actors
           WHERE id = $1
           AND role = 'restaurant'`,
          [restaurantId]
        )
      ).rows[0];

      if (!actor) {
        fail(
          404,
          'RESTAURANT_NOT_FOUND',
          'Restaurant not found'
        );
      }

      const origin = pickup ?? point(actor);

      // Detect attempts to reuse an idempotency key
      // with different order details
      const hash = hashBody({
        restaurantId,
        origin,
        delivery,
        total,
        items
      });

      const result = await transaction(async (c) => {

        const inserted = (
          await c.query(
            `INSERT INTO orders(
              id,
              customer_id,
              restaurant_id,
              idempotency_key,
              request_hash,
              total,
              items,
              pickup_lat,
              pickup_lng,
              delivery_lat,
              delivery_lng,
              promised_at
            )
            VALUES(
              $1, $2, $3, $4, $5, $6,
              $7, $8, $9, $10, $11,
              clock_timestamp() + interval '45 minutes'
            )
            ON CONFLICT(customer_id, idempotency_key)
            DO NOTHING
            RETURNING *`,
            [
              randomUUID(),
              p.sub,
              restaurantId,
              idempotency,
              hash,
              total / 100,
              JSON.stringify(items),
              origin.lat,
              origin.lng,
              delivery.lat,
              delivery.lng
            ]
          )
        ).rows[0];

        if (inserted) {
          return {
            order: inserted,
            created: true
          };
        }

        // Existing key: retrieve the original order
        const existing = (
          await c.query(
            `SELECT o.*, a.rider_id
             FROM orders o
             LEFT JOIN assignments a ON a.order_id = o.id
             WHERE o.customer_id = $1
             AND o.idempotency_key = $2`,
            [
              p.sub,
              idempotency
            ]
          )
        ).rows[0];

        if (!existing || existing.request_hash !== hash) {
          fail(
            409,
            'IDEMPOTENCY_CONFLICT',
            'Key already used for a different order'
          );
        }

        return {
          order: existing,
          created: false
        };
      });

      return reply
        .code(result.created ? 201 : 200)
        .send(orderJson(result.order));
    }
  );

  // Get order details
  app.get(
    '/api/orders/:id',
    {
      preHandler: authenticate,

      schema: {
        tags: ['Orders'],
        security: bearer,
        params: idParam
      }
    },

    async (req) => {

      const id = requireId((req.params as any).id);

      const order = await fetchOrder(
        id,
        principal(req)
      );

      return orderJson(order);
    }
  );

  // Update order status
  app.post(
    '/api/orders/:id/status',
    {
      preHandler: authenticate,

      schema: {
        tags: ['Orders'],
        security: bearer,
        params: idParam,

        body: {
          type: 'object',
          required: ['status'],

          properties: {
            status: { type: 'string' }
          },

          additionalProperties: false
        }
      }
    },

    async (req) => {

      const p = principal(req);

      const id = requireId(
        (req.params as any).id
      );

      const to = String(
        (req.body as any).status
      ).trim().toUpperCase() as Status;

      if (!statuses.includes(to)) {
        fail(
          400,
          'INVALID_STATUS',
          'Unknown order status'
        );
      }

      return transaction(async (c) => {

        // Lock the order before validating its current state
        const o = await lockedOrder(c, id);

        validateTransition(o, to, p);

        // Release rider workload on terminal transitions
        if (to === 'CANCELLED' || to === 'DELIVERED') {
          await cancelOrRelease(
            c,
            o,
            to === 'CANCELLED'
          );
        }

        const stamp: Partial<Record<Status, string>> = {
          ACCEPTED: 'accepted_at',
          READY: 'ready_at',
          PICKED_UP: 'picked_up_at',
          DELIVERED: 'delivered_at'
        };

        const updated = (
          await c.query(
            `UPDATE orders
             SET status = $2,
                 updated_at = clock_timestamp(),
                 payment_status = CASE
                   WHEN $2 = 'CANCELLED'
                   AND payment_status = 'PAID'
                   THEN 'REFUND_PENDING'
                   ELSE payment_status
                 END` +
            (
              stamp[to]
                ? ', ' + stamp[to] + ' = clock_timestamp()'
                : ''
            ) +
            ' WHERE id = $1 RETURNING *',
            [id, to]
          )
        ).rows[0];

        // Persist dispatch request atomically.
        // Actual rider search is handled by the worker.
        if (to === 'READY') {
          await event(c, 'dispatch', {
            orderId: id
          });
        }

        // Notify realtime tracking
        await event(c, 'track', {
          orderId: id
        });

        return orderJson({
          ...updated,
          rider_id: o.rider_id
        });
      });
    }
  );
}
