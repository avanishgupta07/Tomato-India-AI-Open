import {
  test,
  before,
  after
} from 'node:test';

import assert from 'node:assert/strict';

import {
  createHmac,
  randomUUID
} from 'node:crypto';

import type {
  FastifyInstance
} from 'fastify';

import { buildApp } from '../src/app.ts';

import { pool } from '../src/infra/db.ts';

import {
  redis,
  seenKey,
  geoKey,
  ping,
  online,
  pruneOffline
} from '../src/infra/redis.ts';

import {
  startWorkers
} from '../src/workers/queue.ts';

import { config } from '../src/config.ts';


// =====================================================
// 1. TEST CONFIGURATION
// =====================================================

let app: FastifyInstance;

let stop: (() => Promise<void>) | undefined;

let closeStreams: (() => void) | undefined;

let base: string;


const sleep = (ms: number) =>

  new Promise<void>(
    resolve => setTimeout(resolve, ms)
  );


const near = {

  lat: 12.9716,

  lng: 77.5946

};


const drop = {

  lat: 12.98,

  lng: 77.61

};


type Actor = {

  id: string;

  token: string;

  capacity?: number;

};


type Actors = {

  riders: Actor[];

  restaurants: Actor[];

  customers: Actor[];

};


type Offer = {

  offer_id: string;

  order_id: string;

};


let actors: Actors;


// =====================================================
// 2. WAIT FOR ASYNCHRONOUS CONDITIONS
// =====================================================

async function until<T>(

  fn: () => Promise<T | null | false | undefined>,

  ms = 12000

): Promise<T> {

  const end = Date.now() + ms;

  while (Date.now() < end) {

    const value = await fn();

    if (value) {

      return value;

    }

    await sleep(100);

  }

  throw new Error(
    'Timed out waiting for condition'
  );

}


// =====================================================
// 3. API TEST HELPERS
// =====================================================

async function api(

  method: 'GET' | 'POST',

  url: string,

  token?: string,

  body?: unknown,

  extra: Record<string, string> = {}

) {

  const response = await app.inject({

    method,

    url,

    headers: {

      ...(token

        ? {
            authorization: 'Bearer ' + token
          }

        : {}),

      ...extra

    },

    ...(body === undefined

      ? {}

      : {
          payload: body as any
        })

  });


  let json: any;

  try {

    json = response.json();

  } catch {

    json = response.body;

  }


  return {

    status: response.statusCode,

    json

  };

}


async function ok(

  method: 'GET' | 'POST',

  url: string,

  token?: string,

  body?: unknown,

  extra: Record<string, string> = {}

) {

  const response = await api(

    method,

    url,

    token,

    body,

    extra

  );


  assert.ok(

    response.status >= 200 &&

    response.status < 300,

    JSON.stringify(response)

  );

  return response.json;

}


// =====================================================
// 4. TEST ACTOR SETUP
// =====================================================

async function refreshRiders() {

  for (

    const [i, rider]

    of actors.riders.slice(0, 2).entries()

  ) {

    await ok(

      'POST',

      '/api/riders/' + rider.id + '/location',

      rider.token,

      {

        lat: near.lat + 0.002 * i,

        lng: near.lng

      }

    );

  }

}


async function setup() {

  actors = await ok(

    'POST',

    '/api/eval/actors',

    undefined,

    {

      riders: 3,

      restaurants: 1,

      customers: 2,

      near,

      rider_capacity: 1

    }

  );


  assert.equal(actors.riders.length, 3);

  assert.equal(actors.riders[0].capacity, 1);


  for (const [i, rider] of actors.riders.entries()) {

    await ok(

      'POST',

      '/api/riders/' + rider.id + '/location',

      rider.token,

      {

        lat: near.lat + 0.002 * i,

        lng: near.lng

      }

    );

  }


  // Third rider is intentionally offline.
  await redis.zadd(

    seenKey,

    Date.now() - 61000,

    actors.riders[2].id

  );

}


// =====================================================
// 5. PAYMENT WEBHOOK HELPER
// =====================================================

function payment(

  id: string,

  eventId: string = randomUUID(),

  secret = config.webhookSecret,

  amount = 350,

  timestamp = Math.floor(Date.now() / 1000)

) {

  const raw = JSON.stringify({

    id: eventId,

    type: 'payment.succeeded',

    data: {

      order_id: id,

      amount

    }

  });


  const signature = createHmac(

    'sha256',

    secret

  )

    .update(timestamp + '.' + raw)

    .digest('hex');


  return api(

    'POST',

    '/api/payments/webhook',

    undefined,

    raw,

    {

      'content-type': 'application/json',

      'x-signature':

        't=' + timestamp +

        ',v1=' + signature

    }

  );

}


// =====================================================
// 6. ORDER AND OFFER HELPERS
// =====================================================

const status = (

  id: string,

  s: string,

  token = actors.restaurants[0].token

) => api(

  'POST',

  '/api/orders/' + id + '/status',

  token,

  { status: s }

);


const payload = () => ({

  restaurant_id: actors.restaurants[0].id,

  delivery: drop,

  total: 350

});


const create = (

  key: string = randomUUID(),

  body = payload()

) => api(

  'POST',

  '/api/orders',

  actors.customers[0].token,

  body,

  {

    'idempotency-key': key

  }

);


async function ready(): Promise<string> {

  const response = await create();

  assert.equal(

    response.status,

    201,

    JSON.stringify(response)

  );


  const id: string = response.json.id;


  assert.equal(

    (await payment(id)).status,

    200

  );


  assert.equal(

    (await status(id, 'ACCEPTED')).status,

    200

  );


  assert.equal(

    (await status(id, 'READY')).status,

    200

  );


  return id;

}


async function offers(

  rider: Actor

): Promise<Offer[]> {

  return (

    await ok(

      'GET',

      '/api/riders/' + rider.id + '/offers',

      rider.token

    )

  ).offers;

}


async function accept(

  rider: Actor,

  offerId: string

) {

  return api(

    'POST',

    '/api/riders/' +

      rider.id +

      '/offers/' +

      offerId +

      '/accept',

    rider.token

  );

}


// =====================================================
// 7. START AND STOP TEST SERVICES
// =====================================================

before(async () => {

  assert.equal(

    config.evalEnabled,

    true,

    'Enable evaluation actors for integration tests'

  );


  // Protect populated order databases.
  const existing = await pool.query(

    'SELECT COUNT(*)::int AS n FROM orders'

  );


  assert.equal(

    existing.rows[0].n,

    0,

    'Integration tests require a fresh database'

  );


  assert.equal(

    await redis.zcard(seenKey),

    0,

    'Integration tests require isolated Redis data'

  );


  // Avoid external model calls during integration tests.
  config.openaiKey = '';


  const built = await buildApp(false);

  app = built.app;

  closeStreams = built.closeStreams;


  await app.listen({

    port: 0,

    host: '127.0.0.1'

  });


  base =

    'http://127.0.0.1:' +

    (app.server.address() as any).port;


  stop = await startWorkers();

  await setup();

});


after(async () => {

  try {

    await stop?.();

  } finally {

    try {

      closeStreams?.();

      await app?.close();

    } finally {

      await Promise.allSettled([

        pool.end(),

        redis.quit()

      ]);

    }

  }

});


// =====================================================
// TEST 1 — AUTH, IDEMPOTENCY AND PAYMENT VALIDATION
// =====================================================

test(

  'Authentication, idempotency, state machine and signed payment replay',

  async () => {

    assert.equal(

      (

        await api(

          'POST',

          '/api/orders',

          undefined,

          payload(),

          {
            'idempotency-key': 'x'
          }

        )

      ).status,

      401

    );


    const key = randomUUID();


    // Create the same order concurrently 25 times.
    const all = await Promise.all(

      Array.from(

        { length: 25 },

        () => create(key)

      )

    );


    assert.ok(

      all.every(

        response =>

          response.status === 200 ||

          response.status === 201

      ),

      JSON.stringify(all)

    );


    assert.equal(

      new Set(all.map(

        response => response.json.id

      )).size,

      1

    );


    assert.equal(

      all.filter(

        response => response.status === 201

      ).length,

      1

    );


    const id = all[0].json.id;


    assert.equal(all[0].json.total, 350);


    // Same key, different payload.
    assert.equal(

      (

        await create(

          key,

          {
            ...payload(),
            total: 351
          }

        )

      ).status,

      409

    );


    // Another customer cannot read the order.
    assert.equal(

      (

        await api(

          'GET',

          '/api/orders/' + id,

          actors.customers[1].token

        )

      ).status,

      403

    );


    // Unpaid order cannot be accepted.
    assert.equal(

      (await status(id, 'ACCEPTED')).status,

      409

    );


    // Forged payment.
    assert.equal(

      (

        await payment(

          id,

          randomUUID(),

          'forged'

        )

      ).status,

      401

    );


    // Incorrect amount.
    assert.equal(

      (

        await payment(

          id,

          randomUUID(),

          config.webhookSecret,

          351

        )

      ).status,

      409

    );


    // Stale signature.
    assert.equal(

      (

        await payment(

          id,

          randomUUID(),

          config.webhookSecret,

          350,

          Math.floor(Date.now() / 1000) - 301

        )

      ).status,

      401

    );


    const eventId = randomUUID();


    assert.equal(

      (await payment(id, eventId)).status,

      200

    );


    // Replay must be rejected.
    assert.equal(

      (await payment(id, eventId)).status,

      409

    );


    // Illegal state transition.
    assert.equal(

      (await status(id, 'READY')).status,

      409

    );


    assert.equal(

      (await status(id, 'ACCEPTED')).status,

      200

    );


    assert.equal(

      (await status(id, 'CANCELLED')).status,

      200

    );

  }

);


// =====================================================
// TEST 2 — CONCURRENT PAYMENT REPLAY
// =====================================================

test(

  'Concurrent webhook replays create exactly one payment',

  async () => {

    const created = await create();

    assert.equal(created.status, 201);


    const id = created.json.id;

    const eventId = randomUUID();


    const race = await Promise.all(

      Array.from(

        { length: 12 },

        () => payment(id, eventId)

      )

    );


    assert.equal(

      race.filter(

        response => response.status === 200

      ).length,

      1

    );


    assert.equal(

      race.filter(

        response =>

          response.status === 409 &&

          response.json.error.code ===

            'WEBHOOK_REPLAY'

      ).length,

      11

    );


    const events = await pool.query(

      `SELECT COUNT(*)::int AS n

       FROM payment_events

       WHERE order_id = $1`,

      [id]

    );


    assert.equal(events.rows[0].n, 1);


    const paidOrder = await pool.query(

      `SELECT payment_status

       FROM orders

       WHERE id = $1`,

      [id]

    );


    assert.equal(

      paidOrder.rows[0].payment_status,

      'PAID'

    );


    // A new payment ID must not pay the order twice.
    const secondPayment = await payment(id);

    assert.equal(secondPayment.status, 409);

    assert.equal(

      secondPayment.json.error.code,

      'ALREADY_PAID'

    );


    // Reject malformed, correctly signed event.
    assert.equal(

      (await payment(id, ' ')).status,

      400

    );


    assert.equal(

      (await status(id, 'CANCELLED')).status,

      200

    );

  }

);


// =====================================================
// TEST 3 — REDIS OFFLINE CLEANUP
// =====================================================

test(

  'Stale rider cleanup preserves fresh locations',

  async () => {

    const staleRider = randomUUID();

    const freshRider = randomUUID();


    try {

      await ping(staleRider, near);

      await ping(freshRider, near);


      await redis.zadd(

        seenKey,

        Date.now() - 301000,

        staleRider

      );


      assert.equal(

        await online(staleRider),

        false

      );


      assert.equal(

        await online(freshRider),

        true

      );


      await pruneOffline();


      assert.equal(

        await redis.zscore(geoKey, staleRider),

        null

      );


      assert.equal(

        await redis.zscore(seenKey, staleRider),

        null

      );


      assert.equal(

        await online(freshRider),

        true

      );

    } finally {

      await redis.zrem(

        geoKey,

        staleRider,

        freshRider

      );


      await redis.zrem(

        seenKey,

        staleRider,

        freshRider

      );

    }


    await refreshRiders();

  }

);


// =====================================================
// TEST 4 — NEAREST RIDER, SSE AND CONCURRENT ACCEPTANCE
// =====================================================

test(

  'Nearest rider, concurrent acceptance, SSE and grounded support',

  async () => {

    await refreshRiders();


    const id = await ready();

    const rider = actors.riders[0];


    // Expect the nearest eligible rider to get the offer.
    const offer = await until(

      async () =>

        (await offers(rider)).find(

          item => item.order_id === id

        )

    );


    // Verify the actual 30-second offer lifetime.
    const lifetime = (

      await pool.query(

        `SELECT EXTRACT(

           EPOCH FROM expires_at - created_at

         ) AS seconds

         FROM offers

         WHERE id = $1`,

        [offer.offer_id]

      )

    ).rows[0];


    assert.ok(

      Math.abs(Number(lifetime.seconds) - 30) < 0.1

    );


    const controller = new AbortController();


    const response = await fetch(

      base + '/api/orders/' + id + '/track',

      {

        headers: {

          authorization:

            'Bearer ' + actors.customers[0].token

        },

        signal: controller.signal

      }

    );


    assert.equal(response.status, 200);


    assert.match(

      response.headers.get('content-type')!,

      /event-stream/

    );


    const reader = response.body!.getReader();

    const decoder = new TextDecoder();

    let buffer = '';


    async function snapshot(

      predicate: (data: any) => boolean

    ) {

      return until(async () => {

        while (buffer.includes('\n\n')) {

          const index = buffer.indexOf('\n\n');

          const event = buffer.slice(0, index);

          buffer = buffer.slice(index + 2);


          const line = event

            .split('\n')

            .find(

              item => item.startsWith('data: ')

            );


          if (line) {

            const data = JSON.parse(line.slice(6));

            if (predicate(data)) {

              return data;

            }

          }

        }


        let timeout: NodeJS.Timeout | undefined;


        try {

          const chunk = await Promise.race([

            reader.read(),

            new Promise<never>((_, reject) => {

              timeout = setTimeout(

                () => reject(

                  new Error('SSE read timeout')

                ),

                5000

              );

            })

          ]);


          if (chunk.done) {

            throw new Error('SSE ended');

          }


          buffer += decoder.decode(

            chunk.value,

            { stream: true }

          );

        } finally {

          if (timeout) {

            clearTimeout(timeout);

          }

        }


        return null;

      }, 10000);

    }


    try {

      await snapshot(

        data => data.status === 'READY'

      );


      // Another rider cannot accept this offer.
      assert.equal(

        (

          await accept(

            actors.riders[1],

            offer.offer_id

          )

        ).status,

        404

      );


      // Same rider accepts the same offer 12 times.
      const race = await Promise.all(

        Array.from(

          { length: 12 },

          () => accept(rider, offer.offer_id)

        )

      );


      assert.ok(

        race.every(

          result => result.status === 200

        ),

        JSON.stringify(race)

      );


      // Exactly one permanent assignment.
      const assignmentCount = await pool.query(

        `SELECT COUNT(*)::int AS n

         FROM assignments

         WHERE order_id = $1`,

        [id]

      );


      assert.equal(

        assignmentCount.rows[0].n,

        1

      );


      // Pick up food.
      assert.equal(

        (

          await status(

            id,

            'PICKED_UP',

            rider.token

          )

        ).status,

        200

      );


      const first = await snapshot(

        data =>

          data.status === 'PICKED_UP' &&

          data.rider_location

      );


      // Move rider closer to customer.
      await ok(

        'POST',

        '/api/riders/' + rider.id + '/location',

        rider.token,

        drop

      );


      const second = await snapshot(

        data =>

          data.status === 'PICKED_UP' &&

          data.rider_location &&

          Math.abs(

            data.rider_location.lat - drop.lat

          ) < 0.0001

      );


      assert.ok(

        second.eta_minutes <= first.eta_minutes

      );


      // AI must use actual order state.
      const support = await ok(

        'POST',

        '/api/support/ask',

        actors.customers[0].token,

        {

          order_id: id,

          question: 'Where is my order?'

        }

      );


      assert.equal(

        support.status,

        'PICKED_UP'

      );


      assert.ok(

        support.tools_used.includes(

          'get_order_status'

        )

      );


      assert.ok(

        support.tools_used.includes(

          'classify_delay_reason'

        )

      );


      assert.equal(

        support.mode,

        'deterministic_tools'

      );


      // Another customer cannot access support data.
      assert.equal(

        (

          await api(

            'POST',

            '/api/support/ask',

            actors.customers[1].token,

            {

              order_id: id,

              question: 'Where is my order?'

            }

          )

        ).status,

        403

      );


      assert.equal(

        (

          await status(

            id,

            'DELIVERED',

            rider.token

          )

        ).status,

        200

      );


      const delivered = await snapshot(

        data => data.status === 'DELIVERED'

      );


      assert.equal(delivered.eta_minutes, 0);

      assert.equal(delivered.rider_location, null);

    } finally {

      controller.abort();

      await reader.cancel().catch(() => {});

    }


    await refreshRiders();

  }

);


// =====================================================
// TEST 5 — PARALLEL DISPATCH AND OFFER EXPIRATION
// =====================================================

test(

  'Parallel dispatch respects capacity and rejects expired offers',

  async () => {

    await refreshRiders();


    const ids = await Promise.all(

      Array.from(

        { length: 4 },

        () => ready()

      )

    );


    // Two online capacity-one riders, four orders.
    const pending = await until(async () => {

      const { rows } = await pool.query(

        `SELECT *

         FROM offers

         WHERE order_id = ANY($1::uuid[])

         AND status = 'PENDING'`,

        [ids]

      );


      return rows.length === 2

        ? rows

        : null;

    });


    assert.equal(

      new Set(

        pending.map(item => item.rider_id)

      ).size,

      2

    );


    // Offline rider must not receive an offer.
    assert.ok(

      !pending.some(

        item =>

          item.rider_id === actors.riders[2].id

      )

    );


    // Accept both available offers.
    for (const item of pending) {

      const rider = actors.riders.find(

        actor => actor.id === item.rider_id

      );


      assert.ok(rider);


      assert.equal(

        (await accept(rider, item.id)).status,

        200

      );

    }


    const counts = (

      await pool.query(

        `SELECT *

         FROM riders

         WHERE id = ANY($1::uuid[])`,

        [actors.riders.map(actor => actor.id)]

      )

    ).rows;


    assert.ok(

      counts.every(

        rider =>

          rider.active_count +

          rider.reserved_count <=

          rider.capacity

      )

    );


    // Complete the first two orders.
    for (const item of pending) {

      const rider = actors.riders.find(

        actor => actor.id === item.rider_id

      );


      assert.ok(rider);


      assert.equal(

        (

          await status(

            item.order_id,

            'PICKED_UP',

            rider.token

          )

        ).status,

        200

      );


      assert.equal(

        (

          await status(

            item.order_id,

            'DELIVERED',

            rider.token

          )

        ).status,

        200

      );

    }


    const rest = ids.filter(

      id => !pending.some(

        item => item.order_id === id

      )

    );


    // Remaining two orders receive offers.
    const next = await until(async () => {

      const { rows } = await pool.query(

        `SELECT *

         FROM offers

         WHERE order_id = ANY($1::uuid[])

         AND status = 'PENDING'`,

        [rest]

      );


      return rows.length === 2

        ? rows

        : null;

    });


    const expired = next[0];


    const rider = actors.riders.find(

      actor => actor.id === expired.rider_id

    );


    assert.ok(rider);


    // Advance only the test offer deadline.
    await pool.query(

      `UPDATE offers

       SET expires_at =

         clock_timestamp() - interval '1 second'

       WHERE id = $1`,

      [expired.id]

    );


    // Late acceptance must fail.
    assert.equal(

      (await accept(rider, expired.id)).status,

      409

    );


    // Make the existing expiration event due.
    await pool.query(

      `UPDATE outbox

       SET run_at = clock_timestamp()

       WHERE kind = 'expire'

       AND payload->>'offerId' = $1

       AND published_at IS NULL`,

      [expired.id]

    );


    await until(async () => {

      const result = await pool.query(

        `SELECT status

         FROM offers

         WHERE id = $1`,

        [expired.id]

      );


      return result.rows[0].status === 'EXPIRED'

        ? true

        : null;

    });


    // Free the other rider.
    assert.equal(

      (

        await status(

          next[1].order_id,

          'CANCELLED'

        )

      ).status,

      200

    );


    // Expired order must be offered to another rider.
    const replacement = await until(async () => {

      const result = await pool.query(

        `SELECT *

         FROM offers

         WHERE order_id = $1

         AND status = 'PENDING'`,

        [expired.order_id]

      );


      return result.rows[0];

    });


    assert.notEqual(

      replacement.rider_id,

      expired.rider_id

    );


    assert.equal(

      (

        await status(

          expired.order_id,

          'CANCELLED'

        )

      ).status,

      200

    );


    const drift = (

      await pool.query(

        `SELECT r.id

         FROM riders r

         WHERE r.id = ANY($1::uuid[])

         AND (

           r.active_count <> (

             SELECT COUNT(*)

             FROM assignments a

             WHERE a.rider_id = r.id

             AND a.released_at IS NULL

           )

           OR r.reserved_count <> (

             SELECT COUNT(*)

             FROM offers o

             WHERE o.rider_id = r.id

             AND o.status = 'PENDING'

           )

           OR r.active_count +

              r.reserved_count > r.capacity

         )`,

        [actors.riders.map(actor => actor.id)]

      )

    ).rows;


    assert.equal(drift.length, 0);

  }

);


// =====================================================
// TEST 6 — EXPLICIT CAPACITY-TWO CONCURRENCY
// =====================================================

test(

  'Capacity-two rider accepts two orders but cannot accept a third',

  async () => {

    const previousActors = actors;


    // Exclude original riders from this scenario.
    for (const rider of previousActors.riders) {

      await redis.zadd(

        seenKey,

        Date.now() - 61000,

        rider.id

      );

    }


    actors = await ok(

      'POST',

      '/api/eval/actors',

      undefined,

      {

        riders: 1,

        restaurants: 1,

        customers: 1,

        near,

        rider_capacity: 2

      }

    );


    const rider = actors.riders[0];


    assert.equal(rider.capacity, 2);


    try {

      await ok(

        'POST',

        '/api/riders/' + rider.id + '/location',

        rider.token,

        near

      );


      // Three orders compete for one capacity-two rider.
      const ids = await Promise.all(

        Array.from(

          { length: 3 },

          () => ready()

        )

      );


      const pending = await until(async () => {

        const result = await offers(rider);


        const matching = result.filter(

          offer => ids.includes(offer.order_id)

        );


        return matching.length === 2

          ? matching

          : null;

      });


      // Accept both offers concurrently.
      const accepted = await Promise.all(

        pending.map(

          offer => accept(

            rider,

            offer.offer_id

          )

        )

      );


      assert.ok(

        accepted.every(

          result => result.status === 200

        )

      );


      const capacity = await pool.query(

        `SELECT

           capacity,

           active_count,

           reserved_count

         FROM riders

         WHERE id = $1`,

        [rider.id]

      );


      assert.equal(

        capacity.rows[0].active_count,

        2

      );


      assert.equal(

        capacity.rows[0].reserved_count,

        0

      );


      const thirdId = ids.find(

        id => !pending.some(

          offer => offer.order_id === id

        )

      )!;


      // Allow another dispatch retry to occur.
      await sleep(

        config.retrySeconds * 1000 + 500

      );


      // Rider is full: no third offer.
      assert.equal(

        (await offers(rider)).length,

        0

      );


      const thirdAssignment = await pool.query(

        `SELECT COUNT(*)::int AS n

         FROM assignments

         WHERE order_id = $1`,

        [thirdId]

      );


      assert.equal(

        thirdAssignment.rows[0].n,

        0

      );


      // Release one capacity slot.
      const first = pending[0].order_id;


      assert.equal(

        (

          await status(

            first,

            'PICKED_UP',

            rider.token

          )

        ).status,

        200

      );


      assert.equal(

        (

          await status(

            first,

            'DELIVERED',

            rider.token

          )

        ).status,

        200

      );


      // Third order can now be offered.
      const thirdOffer = await until(

        async () =>

          (await offers(rider)).find(

            offer => offer.order_id === thirdId

          )

      );


      assert.equal(

        (

          await accept(

            rider,

            thirdOffer.offer_id

          )

        ).status,

        200

      );


      // Deliver both remaining orders.
      for (

        const id of [

          pending[1].order_id,

          thirdId

        ]

      ) {

        assert.equal(

          (

            await status(

              id,

              'PICKED_UP',

              rider.token

            )

          ).status,

          200

        );


        assert.equal(

          (

            await status(

              id,

              'DELIVERED',

              rider.token

            )

          ).status,

          200

        );

      }


      const final = await pool.query(

        `SELECT

           active_count,

           reserved_count

         FROM riders

         WHERE id = $1`,

        [rider.id]

      );


      assert.equal(

        final.rows[0].active_count,

        0

      );


      assert.equal(

        final.rows[0].reserved_count,

        0

      );

    } finally {

      actors = previousActors;

    }

  }

);


// =====================================================
// TEST 7 — DOCUMENTATION AND RATE LIMITING
// =====================================================

test(

  'OpenAPI documentation and Redis-backed rate limiting',

  async () => {

    const docs = await ok(

      'GET',

      '/docs/json'

    );


    assert.ok(

      docs.paths['/api/payments/webhook']

        .post.requestBody

    );


    assert.ok(

      docs.paths['/api/orders/{id}/track']

        .get.responses['200']

        .content['text/event-stream']

    );


    assert.ok(

      docs.paths['/api/support/ask']

        .post.responses['200']

    );


    assert.equal(

      (

        await api(

          'GET',

          '/api/orders/' +

            randomUUID() +

            '/track',

          actors.customers[1].token

        )

      ).status,

      404

    );


    // Repeated failed login attempts trigger rate limit.
    const results = await Promise.all(

      Array.from(

        { length: 25 },

        () => api(

          'POST',

          '/api/auth/login',

          undefined,

          {

            email: 'nonexistent@example.com',

            password: 'wrong-password'

          }

        )

      )

    );


    assert.ok(

      results.some(

        response => response.status === 429

      ),

      JSON.stringify(results)

    );

  }

);