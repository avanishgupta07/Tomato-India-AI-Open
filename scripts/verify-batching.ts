import assert from 'node:assert/strict';

import {
  createHmac,
  randomUUID
} from 'node:crypto';

const base =
  process.env.BASE_URL ??
  'http://localhost:3000';

const secret =
  process.env.PAYMENT_WEBHOOK_SECRET ??
  'whsec_aiopen_r2_test';

const near = {
  lat: 12.9716,
  lng: 77.5946
};

const sleep = (ms: number) =>
  new Promise(resolve => setTimeout(resolve, ms));

type Actor = {
  id: string;
  token: string;
};

type Offer = {
  offer_id: string;
  order_id: string;
};


// =====================================================
// HTTP REQUEST HELPER
// =====================================================

async function request(

  method: string,

  path: string,

  token?: string,

  body?: unknown,

  extra: Record<string, string> = {}

) {

  const response = await fetch(base + path, {

    method,

    headers: {

      ...(token
        ? { Authorization: 'Bearer ' + token }
        : {}),

      ...(body !== undefined
        ? { 'Content-Type': 'application/json' }
        : {}),

      ...extra

    },

    body:

      body === undefined

        ? undefined

        : typeof body === 'string'

          ? body

          : JSON.stringify(body),

    signal: AbortSignal.timeout(10000)

  });

  const data = await response.json() as any;

  if (!response.ok) {

    throw new Error(

      method + ' ' + path +

      ' HTTP ' + response.status +

      ' ' + JSON.stringify(data)

    );

  }

  return data;

}


// =====================================================
// SIGN AND PROCESS PAYMENT
// =====================================================

async function pay(orderId: string) {

  const raw = JSON.stringify({

    id: randomUUID(),

    type: 'payment.succeeded',

    data: {
      order_id: orderId,
      amount: 350
    }

  });

  const t = Math.floor(Date.now() / 1000);

  const signature = createHmac('sha256', secret)

    .update(t + '.' + raw)

    .digest('hex');

  await request(

    'POST',

    '/api/payments/webhook',

    undefined,

    raw,

    {
      'X-Signature':
        't=' + t + ',v1=' + signature
    }

  );

}


// =====================================================
// PREPARE A PAID READY ORDER
// =====================================================

async function prepareOrder(

  customer: Actor,

  restaurant: Actor,

  delivery: { lat: number; lng: number }

): Promise<string> {

  const order = await request(

    'POST',

    '/api/orders',

    customer.token,

    {

      restaurant_id: restaurant.id,

      delivery,

      total: 350

    },

    {
      'Idempotency-Key': randomUUID()
    }

  );

  await pay(order.id);

  await request(

    'POST',

    `/api/orders/${order.id}/status`,

    restaurant.token,

    { status: 'ACCEPTED' }

  );

  await request(

    'POST',

    `/api/orders/${order.id}/status`,

    restaurant.token,

    { status: 'READY' }

  );

  return order.id;

}


// =====================================================
// WAIT FOR ASYNCHRONOUS DISPATCH
// =====================================================

async function getOffers(
  rider: Actor
): Promise<Offer[]> {

  const response = await request(

    'GET',

    `/api/riders/${rider.id}/offers`,

    rider.token

  );

  return response.offers;

}


async function waitForOffer(

  rider: Actor,

  orderIds: string[]

): Promise<Offer> {

  const deadline = Date.now() + 15000;

  while (Date.now() < deadline) {

    const offers = await getOffers(rider);

    const match = offers.find(
      offer => orderIds.includes(offer.order_id)
    );

    if (match) return match;

    await sleep(300);

  }

  throw new Error('Timed out waiting for rider offer');

}


async function accept(

  rider: Actor,

  offer: Offer

) {

  return request(

    'POST',

    `/api/riders/${rider.id}/offers/${offer.offer_id}/accept`,

    rider.token

  );

}


async function cancel(

  restaurant: Actor,

  orderId: string

) {

  await request(

    'POST',

    `/api/orders/${orderId}/status`,

    restaurant.token,

    { status: 'CANCELLED' }

  );

}


// =====================================================
// OPEN REAL SERVER-SENT EVENT STREAM
// =====================================================

async function openTracking(

  orderId: string,

  customer: Actor

) {

  const response = await fetch(

    `${base}/api/orders/${orderId}/track`,

    {

      headers: {

        Authorization:
          'Bearer ' + customer.token

      },

      signal: AbortSignal.timeout(15000)

    }

  );

  assert.equal(response.status, 200);

  assert.ok(

    response.headers.get('content-type')

      ?.includes('text/event-stream')

  );

  assert.ok(response.body);

  const reader = response.body.getReader();

  const decoder = new TextDecoder();

  let buffer = '';

  return {

    async next(): Promise<any> {

      while (true) {

        const boundary = buffer.indexOf('\n\n');

        if (boundary !== -1) {

          const frame = buffer.slice(0, boundary);

          buffer = buffer.slice(boundary + 2);

          const line = frame.split('\n')

            .find(value => value.startsWith('data: '));

          if (line) {

            return JSON.parse(line.slice(6));

          }

          continue;

        }

        const chunk = await reader.read();

        if (chunk.done) {

          throw new Error('Tracking stream ended');

        }

        buffer += decoder.decode(

          chunk.value,

          { stream: true }

        );

      }

    },

    async close() {

      await reader.cancel().catch(() => {});

    }

  };

}


// =====================================================
// COMPLETE BATCHING VERIFICATION
// =====================================================

async function main() {

  // Prevent accidentally testing the current
  // public submission before local validation.

  const hostname = new URL(base).hostname;

  assert.ok(

    ['localhost', '127.0.0.1'].includes(hostname) ||

    process.env.ALLOW_REMOTE_BATCH_TEST === 'true',

    'Use an isolated local deployment first'

  );

  console.log('Creating isolated evaluation actors...');

  const actors = await request(

    'POST',

    '/api/eval/actors',

    undefined,

    {

      riders: 1,

      restaurants: 1,

      customers: 4,

      near,

      rider_capacity: 2

    }

  ) as {

    riders: Actor[];

    restaurants: Actor[];

    customers: Actor[];

  };

  const rider = actors.riders[0];

  const restaurant = actors.restaurants[0];

  const customers = actors.customers;

  await request(

    'POST',

    `/api/riders/${rider.id}/location`,

    rider.token,

    near

  );


  // ===================================================
  // TEST 1: ASSIGN FIRST ORDER
  // ===================================================

  console.log('Testing initial assignment...');

  const first = await prepareOrder(

    customers[0],

    restaurant,

    {

      lat: 12.9916,

      lng: 77.5946

    }

  );

  await accept(

    rider,

    await waitForOffer(rider, [first])

  );


  // ===================================================
  // TEST 2: REJECT INCOMPATIBLE ROUTE
  // ===================================================

  console.log('Testing incompatible second order...');

  const incompatible = await prepareOrder(

    customers[1],

    restaurant,

    {

      lat: 12.9516,

      lng: 77.5946

    }

  );

  await sleep(4000);

  const rejectedOffers = await getOffers(rider);

  assert.ok(

    !rejectedOffers.some(

      offer => offer.order_id === incompatible

    ),

    'Incompatible order must not be offered to occupied rider'

  );

  const incompatibleOrder = await request(

    'GET',

    `/api/orders/${incompatible}`,

    customers[1].token

  );

  assert.equal(incompatibleOrder.rider_id, null);

  assert.equal(

    incompatibleOrder.dispatch_reason,

    'RIDER_UNAVAILABLE'

  );

  await cancel(restaurant, incompatible);


  // ===================================================
  // TEST 3: TWO ORDERS COMPETE FOR ONE SLOT
  // ===================================================

  console.log('Testing concurrent batch capacity...');

  const competingOrders = await Promise.all([

    prepareOrder(

      customers[2],

      restaurant,

      {

        lat: 12.9926,

        lng: 77.5946

      }

    ),

    prepareOrder(

      customers[3],

      restaurant,

      {

        lat: 12.9936,

        lng: 77.5946

      }

    )

  ]);

  const batchOffer = await waitForOffer(

    rider,

    competingOrders

  );

  const second = batchOffer.order_id;

  const other = competingOrders.find(

    id => id !== second

  )!;

  const secondCustomer =

    second === competingOrders[0]

      ? customers[2]

      : customers[3];

  // Multiple concurrent accepts should remain
  // idempotent for the same offer.

  await Promise.all([

    accept(rider, batchOffer),

    accept(rider, batchOffer),

    accept(rider, batchOffer)

  ]);

  await sleep(1500);

  const remainingOffers = await getOffers(rider);

  assert.equal(remainingOffers.length, 0);

  const otherCustomer =

    other === competingOrders[0]

      ? customers[2]

      : customers[3];

  const waitingOrder = await request(

    'GET',

    `/api/orders/${other}`,

    otherCustomer.token

  );

  assert.equal(waitingOrder.rider_id, null);

  await cancel(restaurant, other);


  // ===================================================
  // TEST 4: VERIFY RECOMMENDED ROUTE
  // ===================================================

  console.log('Testing recommended delivery route...');

  const route = await request(

    'GET',

    `/api/riders/${rider.id}/route`,

    rider.token

  );

  assert.equal(route.active_order_count, 2);

  assert.equal(route.stops.length, 4);

  assert.equal(route.stops[0].type, 'PICKUP');

  assert.equal(route.stops[1].type, 'PICKUP');

  assert.equal(route.stops[2].type, 'DELIVERY');

  assert.equal(route.stops[3].type, 'DELIVERY');


  // ===================================================
  // TEST 5: ROUTE-AWARE CUSTOMER TRACKING
  // ===================================================

  console.log('Testing route-aware SSE tracking...');

  const streamA = await openTracking(

    first,

    customers[0]

  );

  try {

    const streamB = await openTracking(

      second,

      secondCustomer

    );

    try {

      const snapshotA = await streamA.next();

      const snapshotB = await streamB.next();

      assert.equal(snapshotA.eta_method, 'batch_route');

      assert.equal(snapshotB.eta_method, 'batch_route');

      assert.equal(snapshotA.batch_size, 2);

      assert.equal(snapshotB.batch_size, 2);

      assert.ok(

        !JSON.stringify(snapshotA).includes(second)

      );

      assert.ok(

        !JSON.stringify(snapshotB).includes(first)

      );

    } finally {

      await streamB.close();

    }

  } finally {

    await streamA.close();

  }


  // ===================================================
  // TEST 6: COMPLETE BOTH PICKUPS
  // ===================================================

  for (const stop of route.stops) {

    if (stop.type !== 'PICKUP') continue;

    await request(

      'POST',

      `/api/orders/${stop.order_id}/status`,

      rider.token,

      { status: 'PICKED_UP' }

    );

  }


  // ===================================================
  // TEST 7: RIDER MOVEMENT UPDATES LIVE ETA
  // ===================================================

  console.log('Testing moving rider ETA updates...');

  const stream = await openTracking(

    first,

    customers[0]

  );

  try {

    const before = await stream.next();

    await request(

      'POST',

      `/api/riders/${rider.id}/location`,

      rider.token,

      {

        lat: 12.9866,

        lng: 77.5946

      }

    );

    let after = await stream.next();

    while (

      Math.abs(

        after.rider_location?.lat - 12.9866

      ) > 0.0001

    ) {

      after = await stream.next();

    }

    assert.equal(after.eta_method, 'batch_route');

    assert.ok(

      after.eta_minutes < before.eta_minutes

    );

  } finally {

    await stream.close();

  }


  // ===================================================
  // TEST 8: DELIVER BOTH ORDERS
  // ===================================================

  const deliveryRoute = await request(

    'GET',

    `/api/riders/${rider.id}/route`,

    rider.token

  );

  for (const stop of deliveryRoute.stops) {

    assert.equal(stop.type, 'DELIVERY');

    await request(

      'POST',

      `/api/orders/${stop.order_id}/status`,

      rider.token,

      { status: 'DELIVERED' }

    );

  }

  const finalRoute = await request(

    'GET',

    `/api/riders/${rider.id}/route`,

    rider.token

  );

  assert.equal(finalRoute.active_order_count, 0);

  console.log(JSON.stringify({

    passed: true,

    compatible_batch_created: true,

    incompatible_route_rejected: true,

    concurrent_capacity_check: true,

    idempotent_acceptance: true,

    route_recommendation_verified: true,

    customer_privacy_verified: true,

    live_sse_verified: true,

    eta_updates_verified: true,

    both_orders_delivered: true,

    remaining_active_orders: 0

  }, null, 2));

}

main().catch(error => {

  console.error(error);

  process.exitCode = 1;

});