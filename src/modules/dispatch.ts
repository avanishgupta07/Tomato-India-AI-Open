import { randomUUID } from 'node:crypto';

import type {
  FastifyInstance,
  FastifyRequest
} from 'fastify';
import {
  getSurgeDispatchPlan
} from './surge-store.ts';

import {
  transaction,
  pool,
  event
} from '../infra/db.ts';
import {
  getActiveRiderRoute
} from './rider-route.ts';

import type { Tx } from '../infra/db.ts';
// Bonus Feature Adding 
import {
  nearby,
  online,
  ping,
  redis,
  location
} from '../infra/redis.ts';
import {
  planBatch,
  defaultBatchOptions
} from './batching.ts';

import type {
  BatchOrder
} from './batching.ts';

import { config } from '../config.ts';

import {
  lockedOrder,
  orderJson
} from './orders.ts';

import {
  fail,
  requireId
} from '../errors.ts';

import { point } from '../domain.ts';

import {
  authenticate,
  principal,
  bearer,
  idParam,
  locationSchema
} from './auth.ts';


// =====================================================
// 1. DISPATCH ORDER TO NEAREST AVAILABLE RIDER
// =====================================================

export async function dispatch(orderId: string) {
  // Bonus Task 
  type BatchOrderRow = {
  id: string;
  status: string;
  pickup_lat: number;
  pickup_lng: number;
  delivery_lat: number;
  delivery_lng: number;
};

function toBatchOrder(
  order: BatchOrderRow
): BatchOrder | null {

  if (
    order.status !== 'READY' &&
    order.status !== 'PICKED_UP'
  ) {
    return null;
  }

  return {

    id: order.id,

    status: order.status,

    pickup: {
      lat: Number(order.pickup_lat),
      lng: Number(order.pickup_lng)
    },

    delivery: {
      lat: Number(order.delivery_lat),
      lng: Number(order.delivery_lng)
    }

  };

}


// =====================================================
// CHECK ROUTE COMPATIBILITY FOR A SECOND ORDER
// =====================================================

async function canBatchWithRider(
  c: Tx,
  riderId: string,
  incoming: BatchOrderRow
): Promise<boolean> {

  // The caller already holds the rider row lock.

  const riderLocation = await location(riderId);

  if (!riderLocation) {
    return false;
  }

  // Include both active assignments and valid
  // pending offers when evaluating commitments.

  const { rows } = await c.query<BatchOrderRow>(

    `SELECT o.id,
            o.status,
            o.pickup_lat,
            o.pickup_lng,
            o.delivery_lat,
            o.delivery_lng

     FROM orders o

     JOIN (

       SELECT order_id
       FROM assignments
       WHERE rider_id = $1
         AND released_at IS NULL

       UNION

       SELECT order_id
       FROM offers
       WHERE rider_id = $1
         AND status = 'PENDING'
         AND expires_at > clock_timestamp()

     ) commitments

     ON commitments.order_id = o.id

     WHERE o.id <> $2
       AND o.status IN ('READY', 'PICKED_UP')`,

    [riderId, incoming.id]

  );

  // This feature supports exactly two orders
  // in a combined route.

  if (rows.length !== 1) {
    return false;
  }

  const first = toBatchOrder(rows[0]);

  const second = toBatchOrder(incoming);

  if (!first || !second) {
    return false;
  }

  const plan = planBatch(

    riderLocation,

    first,

    second,

    {
      ...defaultBatchOptions,

      maxPickupDistanceKm:
        config.batching.maxPickupDistanceKm,

      maxDetourRatio:
        config.batching.maxDetourRatio,

      maxExtraEtaMinutes:
        config.batching.maxExtraEtaMinutes
    }

  );

  return plan !== null;

}







  // Dispatch only READY orders.
 const order = (
  await pool.query(
    `SELECT pickup_lat,
            pickup_lng,
            ready_at
     FROM orders
     WHERE id = $1
     AND status = 'READY'`,
    [orderId]
  )
).rows[0];

if (!order) return;

const pickup = {

  lat: order.pickup_lat,

  lng: order.pickup_lng

};

// Demand calculations occur before acquiring
// transactional assignment locks.

const surgePlan = config.surge.enabled

  ? await getSurgeDispatchPlan(

      pickup,

      order.ready_at

    )

  : null;

// Preserve the original strategy when
// surge-aware dispatch is disabled.

const ranked = surgePlan?.ranked ??

  await nearby(pickup);

  await transaction(async c => {

    // Lock order before modifying dispatch state.
    const o = await lockedOrder(c, orderId);

    if (o.status !== 'READY' || o.rider_id) {
      return;
    }

    // Check whether an existing offer is pending.
    const pending = (
      await c.query(
        `SELECT id,
                expires_at <= clock_timestamp() AS expired
         FROM offers
         WHERE order_id = $1
         AND status = 'PENDING'`,
        [orderId]
      )
    ).rows[0];

    if (pending) {

      // Recover an expired offer if expiry processing
      // has been delayed.
      if (pending.expired) {
        await event(c, 'expire', {
          orderId,
          offerId: pending.id
        });
      }

      return;
    }

    // Retrieve previous offers for this order.
    const history = (
      await c.query(
        `SELECT DISTINCT ON (rider_id)
                rider_id, created_at
         FROM offers
         WHERE order_id = $1
         ORDER BY rider_id, created_at DESC`,
        [orderId]
      )
    ).rows;

    const recent = new Map<string, Date>(
      history.map(h => [
        h.rider_id,
        h.created_at
      ])
    );

    // Prefer riders who have not received this order.
    // Previously offered riders can be retried later.
   // Search the preferred radius first, then
// expand to the maximum radius if necessary.

async function* candidates(): AsyncGenerator<string> {

  const considered = new Set<string>();

  // First try unoffered riders within
  // the preferred search radius.

  for (const id of ranked) {

    if (

      !recent.has(id) &&

      !considered.has(id)

    ) {

      considered.add(id);

      yield id;

    }

  }

  let expanded = ranked;

  // If no preferred candidate succeeds,
  // expand without exceeding the configured
  // maximum dispatch radius.

  if (

    surgePlan &&

    surgePlan.decision.preferredRadiusKm <
      config.radiusKm

  ) {

    expanded = await nearby(

      pickup,

      config.radiusKm

    );

    for (const id of expanded) {

      if (

        !recent.has(id) &&

        !considered.has(id)

      ) {

        considered.add(id);

        yield id;

      }

    }

  }

  // Previously offered riders are retried
  // only after the original cooldown.

  for (const id of expanded) {

    const previous = recent.get(id);

    if (

      previous &&

      !considered.has(id) &&

      Date.now() - previous.getTime() > 60_000

    ) {

      considered.add(id);

      yield id;

    }

  }

}

    for await (const riderId of candidates()) {

  // Lock the rider and read authoritative
  // capacity counters.

  const rider = (
    await c.query(
      `SELECT id,
              capacity,
              active_count,
              reserved_count
       FROM riders
       WHERE id = $1
       AND active_count + reserved_count < capacity
       FOR UPDATE SKIP LOCKED`,
      [riderId]
    )
  ).rows[0];

  if (!rider) {
    continue;
  }

  const occupied =
    Number(rider.active_count) +
    Number(rider.reserved_count);

  if (
    config.batching.enabled &&
    occupied > 0
  ) {

    // Maximum two commitments when
    // route-aware batching is enabled.

    if (occupied !== 1) {
      continue;
    }

    const compatible = await canBatchWithRider(
      c,
      riderId,
      o
    );

    if (!compatible) {
      continue;
    }

  } else {

    // Standard dispatch for empty riders,
    // or when batching is disabled.

    if (!await online(riderId)) {
      continue;
    }

  }

  const offerId = randomUUID();

      // Reserve one capacity slot.
      await c.query(
        `UPDATE riders
         SET reserved_count = reserved_count + 1
         WHERE id = $1`,
        [riderId]
      );

      // Create the temporary rider offer.
      await c.query(
        `INSERT INTO offers(
           id,
           order_id,
           rider_id,
           status,
           expires_at
         )
         VALUES(
           $1, $2, $3, 'PENDING',
           clock_timestamp() +
           $4::double precision * interval '1 second'
         )`,
        [
          offerId,
          orderId,
          riderId,
          config.offerSeconds
        ]
      );

      await c.query(
        `UPDATE orders
         SET dispatch_reason = 'OFFER_PENDING',
             updated_at = clock_timestamp()
         WHERE id = $1`,
        [orderId]
      );

      // Schedule asynchronous expiration.
      await event(
        c,
        'expire',
        { orderId, offerId },
        config.offerSeconds
      );

      // Notify realtime tracking.
      await event(c, 'track', { orderId });

      return;
    }

    // No eligible capacity currently available.
    const reason = history.length
      ? 'OFFER_TIMEOUT'
      : 'RIDER_UNAVAILABLE';

    const changed = await c.query(
      `UPDATE orders
       SET dispatch_reason = $2,
           updated_at = clock_timestamp()
       WHERE id = $1
       AND dispatch_reason IS DISTINCT FROM $2`,
      [orderId, reason]
    );

    // Publish updates only when the reason changes.
    if (changed.rowCount) {
      await event(c, 'track', { orderId });
    }

    // Schedule another background dispatch attempt.
   await event(

  c,

  'dispatch',

  { orderId },

  surgePlan?.decision.retryDelaySeconds ??

    config.retrySeconds

);

  });
}


// =====================================================
// 2. EXPIRE OFFER AND RELEASE RESERVED CAPACITY
// =====================================================

async function expireLocked(
  c: Tx,
  orderId: string,
  offerId: string,
  riderId: string
) {

  await c.query(
    `SELECT id
     FROM riders
     WHERE id = $1
     FOR UPDATE`,
    [riderId]
  );

  const done = await c.query(
    `UPDATE offers
     SET status = 'EXPIRED'
     WHERE id = $1
     AND order_id = $2
     AND rider_id = $3
     AND status = 'PENDING'
     AND expires_at <= clock_timestamp()
     RETURNING id`,
    [offerId, orderId, riderId]
  );

  // Already processed or no longer eligible.
  if (!done.rowCount) {
    return false;
  }

  // Release exactly one reserved slot.
  await c.query(
    `UPDATE riders
     SET reserved_count = reserved_count - 1
     WHERE id = $1`,
    [riderId]
  );

  await c.query(
    `UPDATE orders
     SET dispatch_reason = 'OFFER_TIMEOUT',
         updated_at = clock_timestamp()
     WHERE id = $1`,
    [orderId]
  );

  // Find another rider.
  await event(c, 'dispatch', { orderId });

  await event(c, 'track', { orderId });

  return true;
}


// =====================================================
// 3. HANDLE EXPIRATION JOB
// =====================================================

export async function expire(
  orderId: string,
  offerId: string
) {

  await transaction(async c => {

    const o = await lockedOrder(c, orderId);

    if (o.status !== 'READY' || o.rider_id) {
      return;
    }

    const offer = (
      await c.query(
        `SELECT rider_id,
                GREATEST(
                  0,
                  EXTRACT(
                    EPOCH FROM
                    expires_at - clock_timestamp()
                  )
                ) AS remaining
         FROM offers
         WHERE id = $1
         AND order_id = $2
         AND status = 'PENDING'`,
        [offerId, orderId]
      )
    ).rows[0];

    if (!offer) return;

    // Reschedule if the job executes before deadline.
    if (Number(offer.remaining) > 0) {

      await event(
        c,
        'expire',
        { orderId, offerId },
        Number(offer.remaining) + 0.05
      );

      return;
    }

    await expireLocked(
      c,
      orderId,
      offerId,
      offer.rider_id
    );

  });
}


// =====================================================
// 4. ACCEPT RIDER OFFER
// =====================================================

export async function acceptOffer(
  riderId: string,
  offerId: string
) {

  const initial = (
    await pool.query(
      `SELECT order_id
       FROM offers
       WHERE id = $1
       AND rider_id = $2`,
      [offerId, riderId]
    )
  ).rows[0];

  if (!initial) {
    fail(
      404,
      'OFFER_NOT_FOUND',
      'Offer not found'
    );
  }

  return transaction(async c => {

    // Acquire order lock first.
    const o = await lockedOrder(
      c,
      initial.order_id
    );

    const offer = (
      await c.query(
        `SELECT *
         FROM offers
         WHERE id = $1
         AND rider_id = $2`,
        [offerId, riderId]
      )
    ).rows[0];

    if (!offer) {
      fail(
        404,
        'OFFER_NOT_FOUND',
        'Offer not found'
      );
    }

    // Idempotent retry of an accepted offer.
    if (
      offer.status === 'ACCEPTED' &&
      o.rider_id === riderId
    ) {
      return {
        offer_id: offerId,
        order_id: o.id,
        rider_id: riderId,
        status: 'ACCEPTED',
        order: orderJson(o)
      };
    }

    if (offer.status === 'EXPIRED') {
      fail(
        409,
        'OFFER_EXPIRED',
        'Offer expired'
      );
    }

    if (
      o.status !== 'READY' ||
      o.rider_id ||
      offer.status !== 'PENDING'
    ) {
      fail(
        409,
        'OFFER_NOT_AVAILABLE',
        'Offer is no longer available'
      );
    }

    // Acquire rider lock second.
    await c.query(
      `SELECT id
       FROM riders
       WHERE id = $1
       FOR UPDATE`,
      [riderId]
    );

    if (!await online(riderId)) {
      fail(
        409,
        'RIDER_OFFLINE',
        'Rider must have a fresh location'
      );
    }

    // Check the actual database time AFTER locks.
    const changed = await c.query(
      `UPDATE offers
       SET status = 'ACCEPTED'
       WHERE id = $1
       AND status = 'PENDING'
       AND expires_at > clock_timestamp()
       RETURNING id`,
      [offerId]
    );

    if (!changed.rowCount) {
      fail(
        409,
        'OFFER_EXPIRED',
        'Offer expired'
      );
    }

    // Commit the permanent assignment.
    await c.query(
      `INSERT INTO assignments(
         order_id,
         rider_id,
         offer_id
       )
       VALUES ($1, $2, $3)`,
      [o.id, riderId, offerId]
    );

    // Convert reserved capacity into active capacity.
    await c.query(
      `UPDATE riders
       SET reserved_count = reserved_count - 1,
           active_count = active_count + 1
       WHERE id = $1`,
      [riderId]
    );

    const updated = (
      await c.query(
        `UPDATE orders
         SET dispatch_reason = NULL,
             updated_at = clock_timestamp()
         WHERE id = $1
         RETURNING *`,
        [o.id]
      )
    ).rows[0];

    await event(c, 'track', {
      orderId: o.id
    });

    return {
      offer_id: offerId,
      order_id: o.id,
      rider_id: riderId,
      status: 'ACCEPTED',
      order: orderJson({
        ...updated,
        rider_id: riderId
      })
    };

  });
}


// =====================================================
// 5. RIDER API ROUTES
// =====================================================

export async function registerRiders(
  app: FastifyInstance
) {

  // Verify ownership of rider ID.
  const own = (req: FastifyRequest) => {

    const p = principal(
      req,
      'rider',
      'admin'
    );

    const id = requireId(
      (req.params as { id: string }).id
    ).toLowerCase();

    if (
      p.role !== 'admin' &&
      p.sub !== id
    ) {
      fail(
        403,
        'FORBIDDEN',
        'Not your rider ID'
      );
    }

    return id;
  };

  // =====================================================
// GET RECOMMENDED RIDER DELIVERY ROUTE
// =====================================================

app.get('/api/riders/:id/route', {

  preHandler: authenticate,

  schema: {

    tags: ['Riders'],

    security: bearer,

    params: idParam,

    description:
      'Recommended remaining pickup and delivery route'

  }

}, async req => {

  const riderId = own(req);

  if (

    req.user.role === 'admin' &&

    !(await pool.query(

      'SELECT 1 FROM riders WHERE id = $1',

      [riderId]

    )).rowCount

  ) {

    fail(
      404,
      'RIDER_NOT_FOUND',
      'Rider not found'
    );

  }

  const current = await location(riderId);

  if (!current) {

    return {

      rider_id: riderId,

      online: false,

      active_order_count: null,

      stops: [],

      total_distance_km: null,

      reason: 'RIDER_OFFLINE'

    };

  }

  const result = await getActiveRiderRoute(

    riderId,

    current

  );

  return {

    rider_id: riderId,

    online: true,

    active_order_count:
      result.activeOrderCount,

    stops: result.route?.stops.map(stop => ({

      order_id: stop.orderId,

      type: stop.kind,

      location: stop.point,

      distance_from_start_km:
        Number(
          stop.distanceFromStartKm.toFixed(3)
        ),

      eta_minutes:
        Math.ceil(stop.etaMinutes)

    })) ?? [],

    total_distance_km:

      result.route

        ? Number(
            result.route.totalDistanceKm.toFixed(3)
          )

        : null,

    reason:

      result.activeOrderCount === 0

        ? 'NO_ACTIVE_ORDERS'

        : !result.route

          ? 'ROUTE_CAPACITY_NOT_SUPPORTED'

          : null

  };

});


  // Location ingestion
  app.post('/api/riders/:id/location', {

    preHandler: authenticate,

    schema: {
      tags: ['Riders'],
      security: bearer,
      params: idParam,
      body: locationSchema
    }

  }, async req => {

    const id = own(req);

    if (
      req.user.role === 'admin' &&
      !(await pool.query(
        'SELECT 1 FROM riders WHERE id = $1',
        [id]
      )).rowCount
    ) {
      fail(
        404,
        'RIDER_NOT_FOUND',
        'Rider not found'
      );
    }

    const p = point(req.body);

    const timestamp = await ping(id, p);

    await redis.publish(
      'tomato:rider:' + id,
      JSON.stringify({ id, timestamp })
    );

    return {
      id,
      lat: p.lat,
      lng: p.lng,
      timestamp: new Date(timestamp).toISOString(),
      online: true
    };
  });


  // Retrieve active rider offers
  app.get('/api/riders/:id/offers', {

    preHandler: authenticate,

    schema: {
      tags: ['Riders'],
      security: bearer,
      params: idParam
    }

  }, async req => {

    const id = own(req);

    const { rows } = await pool.query(
      `SELECT id AS offer_id, order_id
       FROM offers
       WHERE rider_id = $1
       AND status = 'PENDING'
       AND expires_at > clock_timestamp()
       ORDER BY expires_at`,
      [id]
    );

    return {
      offers: rows
    };
  });


  // Accept a specific offer
  app.post(
    '/api/riders/:id/offers/:offerId/accept',
    {
      preHandler: authenticate,

      schema: {
        tags: ['Riders'],
        security: bearer,

        params: {
          type: 'object',
          required: ['id', 'offerId'],

          properties: {
            id: { type: 'string' },
            offerId: { type: 'string' }
          }
        }
      }
    },

    async req => {

      const params = req.params as {
        id: string;
        offerId: string;
      };

      return acceptOffer(
        own(req),
        requireId(params.offerId)
      );
    }
  );
}