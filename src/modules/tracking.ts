import type { FastifyInstance } from 'fastify';

import type { ServerResponse } from 'node:http';

import { fetchOrder } from './orders.ts';

import type { OrderRow } from './orders.ts';
import { config } from '../config.ts';

import {
  getActiveRiderRoute
} from './rider-route.ts';

import {
  location,
  makeSubscriber
} from '../infra/redis.ts';

import { eta } from '../domain.ts';

import {
  authenticate,
  bearer,
  principal,
  idParam
} from './auth.ts';

import { requireId } from '../errors.ts';


// =====================================================
// 1. CREATE CURRENT TRACKING SNAPSHOT
// =====================================================

// export async function trackingSnapshot(
//   order: OrderRow
// ) {

//   // Do not expose live rider location for completed
//   // or cancelled orders.
//   const active =
//     order.rider_id &&
//     !['CANCELLED', 'DELIVERED'].includes(
//       order.status
//     );

//   const riderLocation = active

//     ? await location(order.rider_id!)

//     : null;

//   const estimatedMinutes = eta(

//     order.status,

//     riderLocation,

//     {
//       lat: order.pickup_lat,
//       lng: order.pickup_lng
//     },

//     {
//       lat: order.delivery_lat,
//       lng: order.delivery_lng
//     }

//   );

//   return {

//     order_id: order.id,

//     status: order.status,

//     payment_status: order.payment_status,

//     rider_id: order.rider_id ?? null,

//     rider_location: riderLocation,

//     location: riderLocation,

//     eta_minutes: estimatedMinutes,

//     eta_seconds:
//       estimatedMinutes === null
//         ? null
//         : estimatedMinutes * 60,

//     dispatch_reason: order.dispatch_reason,

//     timestamp: new Date().toISOString()

//   };

// }



// =====================================================
// 1. CREATE CURRENT TRACKING SNAPSHOT
// =====================================================

export async function trackingSnapshot(
  order: OrderRow
) {

  // Do not expose location for completed
  // or cancelled orders.

  const active =

    order.rider_id &&

    !['CANCELLED', 'DELIVERED'].includes(
      order.status
    );

  const riderLocation = active

    ? await location(order.rider_id!)

    : null;


  // ===================================================
  // STANDARD DISTANCE-BASED ETA
  // ===================================================

  let estimatedMinutes = eta(

    order.status,

    riderLocation,

    {
      lat: order.pickup_lat,
      lng: order.pickup_lng
    },

    {
      lat: order.delivery_lat,
      lng: order.delivery_lng
    }

  );

  let etaMethod:

    'direct_distance' |

    'batch_route' |

    'unavailable' |

    'delivered' =

      order.status === 'DELIVERED'

        ? 'delivered'

        : estimatedMinutes === null

          ? 'unavailable'

          : 'direct_distance';

  let remainingStops: number | null = null;

  let batchSize: number | null = null;


  // ===================================================
  // ROUTE-AWARE ETA FOR BATCHED ORDERS
  // ===================================================

  if (

    config.batching.enabled &&

    order.rider_id &&

    riderLocation &&

    ['READY', 'PICKED_UP'].includes(
      order.status
    )

  ) {

    const result = await getActiveRiderRoute(

      order.rider_id,

      riderLocation

    );

    if (

      result.activeOrderCount === 2 &&

      result.route

    ) {

      // Find only the current customer's
      // delivery stop.

      const deliveryIndex =
        result.route.stops.findIndex(

          stop =>

            stop.orderId === order.id &&

            stop.kind === 'DELIVERY'

        );

      if (deliveryIndex !== -1) {

        const deliveryStop =
          result.route.stops[deliveryIndex];

        estimatedMinutes = Math.max(

          1,

          Math.ceil(deliveryStop.etaMinutes)

        );

        etaMethod = 'batch_route';

        remainingStops =
          deliveryIndex + 1;

        batchSize =
          result.activeOrderCount;

      }

    }

  }


  // ===================================================
  // CUSTOMER-SAFE TRACKING RESPONSE
  // ===================================================

  return {

    order_id: order.id,

    status: order.status,

    payment_status: order.payment_status,

    rider_id: order.rider_id ?? null,

    rider_location: riderLocation,

    location: riderLocation,

    eta_minutes: estimatedMinutes,

    eta_seconds:

      estimatedMinutes === null

        ? null

        : estimatedMinutes * 60,

    eta_method: etaMethod,

    batch_size: batchSize,

    remaining_stops: remainingStops,

    dispatch_reason: order.dispatch_reason,

    timestamp: new Date().toISOString()

  };

}

// =====================================================
// 2. CONNECTED SSE CLIENT MODEL
// =====================================================

type Client = {

  res: ServerResponse;

  orderId: string;

  riderId: string | null;

  busy: boolean;

  dirty: boolean;

  closed: boolean;

  last: string;

  timer?: NodeJS.Timeout;

};

type TrackingSnapshot = Awaited<
  ReturnType<typeof trackingSnapshot>
>;


// =====================================================
// 3. REGISTER REALTIME TRACKING
// =====================================================

export async function registerTracking(
  app: FastifyInstance
) {

  // Dedicated Redis connection for subscriptions.
  const sub = makeSubscriber();

  const clients = new Set<Client>();

  const byOrder = new Map<string, Set<Client>>();

  const byRider = new Map<string, Set<Client>>();

  sub.on('error', error => {

    app.log.error(
      error,
      'Tracking subscriber error'
    );

  });


// =====================================================
// 4. SUBSCRIPTION MANAGEMENT
// =====================================================

  function remove(
    map: Map<string, Set<Client>>,
    key: string | null,
    client: Client
  ) {

    if (!key) return;

    const subscribers = map.get(key);

    subscribers?.delete(client);

    if (subscribers?.size === 0) {

      map.delete(key);

    }

  }


  function add(
    map: Map<string, Set<Client>>,
    key: string | null,
    client: Client
  ) {

    if (!key) return;

    if (!map.has(key)) {

      map.set(key, new Set());

    }

    map.get(key)!.add(client);

  }


// =====================================================
// 5. CLEANUP DISCONNECTED CLIENTS
// =====================================================

  function cleanup(client: Client) {

    if (client.closed) return;

    client.closed = true;

    clearInterval(client.timer);

    clients.delete(client);

    remove(
      byOrder,
      client.orderId,
      client
    );

    remove(
      byRider,
      client.riderId,
      client
    );

  }


// =====================================================
// 6. SEND SSE TRACKING EVENT
// =====================================================

  function send(
    client: Client,
    data: TrackingSnapshot,
    force = false
  ) {

    if (client.closed) return;

    // Unsubscribe from movement updates when the
    // order reaches a terminal status.
    const activeRider = [
      'CANCELLED',
      'DELIVERED'
    ].includes(data.status)

      ? null
      : data.rider_id;

    if (client.riderId !== activeRider) {

      remove(
        byRider,
        client.riderId,
        client
      );

      client.riderId = activeRider;

      add(
        byRider,
        client.riderId,
        client
      );

    }

    // Avoid sending unchanged tracking snapshots.
    const fingerprint = JSON.stringify({

      ...data,

      timestamp: undefined

    });

    if (
      force ||
      fingerprint !== client.last
    ) {

      client.last = fingerprint;

      const writable = client.res.write(

        'event: tracking\n' +

        'data: ' +
          JSON.stringify(data) +
          '\n\n'

      );

      // End slow connections rather than accumulating
      // an unbounded response buffer.
      if (!writable) {

        cleanup(client);

        client.res.end();

      }

    }

  }


// =====================================================
// 7. REFRESH TRACKING SNAPSHOT
// =====================================================

  async function refresh(client: Client) {

    if (client.closed) return;

    // Prevent concurrent refreshes for one client.
    if (client.busy) {

      client.dirty = true;

      return;

    }

    client.busy = true;

    try {

      do {

        client.dirty = false;

        const order = await fetchOrder(
          client.orderId
        );

        const snapshot =
          await trackingSnapshot(order);

        send(client, snapshot);

      } while (
        client.dirty &&
        !client.closed
      );

    } catch (error) {

      app.log.warn(
        error,
        'Tracking refresh failed'
      );

    } finally {

      client.busy = false;

    }

  }


// =====================================================
// 8. HANDLE REDIS PUB/SUB EVENTS
// =====================================================

  sub.on('pmessage', (_pattern, topic) => {

    const isRider = topic.startsWith(
      'tomato:rider:'
    );

    const id = topic.slice(

      isRider

        ? 'tomato:rider:'.length

        : 'tomato:track:'.length

    );

    const subscribers = (

      isRider

        ? byRider

        : byOrder

    ).get(id);

    if (subscribers) {

      for (const client of [...subscribers]) {

        void refresh(client);

      }

    }

  });

  await sub.psubscribe(

    'tomato:track:*',

    'tomato:rider:*'

  );


// =====================================================
// 9. SSE TRACKING API
// =====================================================

  app.get('/api/orders/:id/track', {

    preHandler: authenticate,

    schema: {

      tags: ['Tracking'],

      security: bearer,

      params: idParam,

      description:
        'Live SSE tracking stream. ' +
        'Connect using a Bearer token.'

    }

  }, async (req, reply) => {

    const p = principal(

      req,

      'customer',

      'restaurant',

      'admin'

    );

    const id = requireId(

      (req.params as { id: string }).id

    ).toLowerCase();

    // Verify order ownership before opening SSE.
    const order = await fetchOrder(id, p);

    const snapshot =
      await trackingSnapshot(order);

    // Take control of the raw HTTP response.
    reply.hijack();

    reply.raw.writeHead(200, {

      'Content-Type':
        'text/event-stream; charset=utf-8',

      'Cache-Control':
        'no-cache, no-transform',

      'Connection':
        'keep-alive',

      'X-Accel-Buffering':
        'no'

    });

    const client: Client = {

      res: reply.raw,

      orderId: id,

      riderId: null,

      busy: false,

      dirty: false,

      closed: false,

      last: ''

    };

    clients.add(client);

    add(byOrder, id, client);

    reply.raw.on('close', () => {

      cleanup(client);

    });

    reply.raw.on('error', () => {

      cleanup(client);

    });

    // Send immediate tracking data.
    send(client, snapshot, true);

    // Refresh after registration to close the race
    // between initial database read and subscription.
    void refresh(client);


    // Heartbeat and periodic state reconciliation.
    if (!client.closed) {

      client.timer = setInterval(() => {

        if (client.closed) return;

        const writable = client.res.write(
          ': heartbeat\n\n'
        );

        if (!writable) {

          cleanup(client);

          client.res.end();

          return;

        }

        void refresh(client);

      }, 10000);

    }

  });


// =====================================================
// 10. GRACEFUL SHUTDOWN
// =====================================================

  function closeStreams() {

    for (const client of [...clients]) {

      cleanup(client);

      client.res.end();

    }

  }

  app.addHook('onClose', async () => {

    closeStreams();

    await sub.quit();

  });

  return closeStreams;

}