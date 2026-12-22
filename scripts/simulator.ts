import {
  createHmac,
  randomUUID
} from 'node:crypto';


// =====================================================
// 1. SIMULATOR CONFIGURATION
// =====================================================

const base = (

  process.env.BASE_URL ??
  'http://localhost:3000'

).replace(/\/+$/, '');

const secret =

  process.env.PAYMENT_WEBHOOK_SECRET ??
  'whsec_aiopen_r2_test';

const count = Number(
  process.env.SIM_ORDERS ?? 200
);

const riderCount = Number(
  process.env.SIM_RIDERS ?? 100
);

const seconds = Number(
  process.env.SIM_DURATION_SECONDS ?? 120
);


// Validate simulator configuration.
if (

  !Number.isInteger(count) ||
  count < 1 ||

  !Number.isInteger(riderCount) ||
  riderCount < 1 ||
  riderCount > 1000 ||

  !Number.isFinite(seconds) ||
  seconds <= 0

) {

  throw new Error(
    'Invalid simulator configuration'
  );

}


const sleep = (ms: number) =>

  new Promise<void>(
    resolve => setTimeout(resolve, ms)
  );


// Bengaluru simulation coordinates.
const near = {

  lat: 12.9716,

  lng: 77.5946

};


type Actor = {

  id: string;

  token: string;

  capacity?: number;

};


type Offer = {

  offer_id: string;

  order_id: string;

};


// =====================================================
// 2. HTTP REQUEST HELPER
// =====================================================

async function request(

  method: string,

  path: string,

  token?: string,

  body?: unknown,

  extra: Record<string, string> = {}

) {

  const response = await fetch(

    base + path,

    {

      method,

      headers: {

        ...(token
          ? {
              Authorization: 'Bearer ' + token
            }
          : {}),

        ...(body !== undefined
          ? {
              'Content-Type': 'application/json'
            }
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

    }

  );

  const data = await response.json() as any;

  if (!response.ok) {

    throw new Error(

      method + ' ' +

      path + ' HTTP ' +

      response.status + ' ' +

      JSON.stringify(data)

    );

  }

  return data;

}


// =====================================================
// 3. SIMULATE SIGNED PAYMENT WEBHOOK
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

  const timestamp = Math.floor(
    Date.now() / 1000
  );

  const signature = createHmac(

    'sha256',

    secret

  )

    .update(timestamp + '.' + raw)

    .digest('hex');


  await request(

    'POST',

    '/api/payments/webhook',

    undefined,

    raw,

    {

      'X-Signature':

        't=' + timestamp +

        ',v1=' + signature

    }

  );

}


// =====================================================
// 4. CREATE EVALUATION ACTORS
// =====================================================

console.log(

  'Starting simulation:',

  count,

  'orders,',

  riderCount,

  'riders'

);


const actors = await request(

  'POST',

  '/api/eval/actors',

  undefined,

  {

    riders: riderCount,

    restaurants: 10,

    customers: 20,

    near,

    rider_capacity: 2

  }

) as {

  riders: Actor[];

  restaurants: Actor[];

  customers: Actor[];

};


// =====================================================
// 5. PERFORMANCE METRICS
// =====================================================

let stop = false;

let errors = 0;

let created = 0;

let ready = 0;

let delivered = 0;

let doubleAssignments = 0;

let capacityViolations = 0;

let maxConcurrent = 0;


const knownOrders = new Set<string>();

const completed = new Set<string>();

const assigned = new Map<string, string>();

const readyTimes = new Map<string, number>();

const latencies: number[] = [];


function note(error: unknown) {

  errors++;

  // Prevent thousands of error logs.
  if (errors <= 10) {

    console.error(String(error));

  }

}


// =====================================================
// 6. SIMULATE MOVING RIDERS
// =====================================================

async function ping(rider: Actor) {

  await request(

    'POST',

    '/api/riders/' + rider.id + '/location',

    rider.token,

    {

      lat:
        near.lat +
        (Math.random() - 0.5) * 0.035,

      lng:
        near.lng +
        (Math.random() - 0.5) * 0.035

    }

  );

}


// Make all simulated riders initially online.
await Promise.all(
  actors.riders.map(ping)
);


// =====================================================
// 7. SIMULATE CONCURRENT RIDER FULFILLMENT
// =====================================================

const loops = actors.riders.map(async rider => {

  let nextPing = Date.now() + 5000;

  let active = 0;


  // Track concurrent fulfillment tasks.
  const tasks = new Map<
    string,
    Promise<void>
  >();


  async function fulfill(offer: Offer) {

    try {

      // Accept the rider offer.
      await request(

        'POST',

        '/api/riders/' +
          rider.id +
          '/offers/' +
          offer.offer_id +
          '/accept',

        rider.token

      );


      // Detect assignment to multiple riders.
      const previous =
        assigned.get(offer.order_id);

      if (

        previous &&

        previous !== rider.id

      ) {

        doubleAssignments++;

      }


      if (!previous) {

        assigned.set(
          offer.order_id,
          rider.id
        );

        const readyTime =
          readyTimes.get(offer.order_id);

        if (readyTime !== undefined) {

          latencies.push(
            Date.now() - readyTime
          );

        }

      }


      if (completed.has(offer.order_id)) {

        return;

      }


      // Count confirmed concurrent assignments.
      active++;

      maxConcurrent = Math.max(
        maxConcurrent,
        active
      );


      if (active > (rider.capacity ?? 2)) {

        capacityViolations++;

      }


      // Mark food picked up.
      await request(

        'POST',

        '/api/orders/' +
          offer.order_id +
          '/status',

        rider.token,

        {
          status: 'PICKED_UP'
        }

      );


      // Accelerated delivery with sufficient overlap
      // to exercise multiple active orders.
      await sleep(

        1000 + Math.random() * 500

      );


      // Complete delivery.
      await request(

        'POST',

        '/api/orders/' +
          offer.order_id +
          '/status',

        rider.token,

        {
          status: 'DELIVERED'
        }

      );


      if (!completed.has(offer.order_id)) {

        completed.add(offer.order_id);

        delivered++;

      }

      // Release observed capacity only after success.
      active--;

    } catch (error) {

      note(error);

    }

  }


// =====================================================
// 8. RIDER POLLING LOOP
// =====================================================

  while (!stop) {

    try {

      // Refresh location approximately every 5 seconds.
      if (Date.now() >= nextPing) {

        await ping(rider);

        nextPing = Date.now() + 5000;

      }


      // Poll outstanding rider offers.
      const { offers } = await request(

        'GET',

        '/api/riders/' + rider.id + '/offers',

        rider.token

      ) as {

        offers: Offer[];

      };


      for (const offer of offers) {

        // Ignore orders outside this simulation.
        if (!knownOrders.has(offer.order_id)) {

          continue;

        }


        // Avoid duplicate tasks for the same rider.
        if (

          tasks.has(offer.order_id) ||

          completed.has(offer.order_id)

        ) {

          continue;

        }


        // Start fulfillment asynchronously.
        // Do not wait for the previous delivery.
        tasks.set(

          offer.order_id,

          fulfill(offer).finally(() => {

            tasks.delete(offer.order_id);

          })

        );

      }

    } catch (error) {

      note(error);

    }

    await sleep(
      400 + Math.random() * 200
    );

  }


  // Finish outstanding deliveries before stopping.
  await Promise.all(
    [...tasks.values()]
  );

});


// =====================================================
// 9. GENERATE ORDERS OVER THE TEST WINDOW
// =====================================================

const start = Date.now();

const submissions: Promise<void>[] = [];


for (let i = 0; i < count; i++) {

  const due =

    start +

    i * seconds * 1000 / count;


  if (due > Date.now()) {

    await sleep(
      due - Date.now()
    );

  }


  submissions.push(

    (async () => {

      try {

        const customer =

          actors.customers[
            i % actors.customers.length
          ];

        const restaurant =

          actors.restaurants[
            i % actors.restaurants.length
          ];


        // Create order with an idempotency key.
        const order = await request(

          'POST',

          '/api/orders',

          customer.token,

          {

            restaurant_id: restaurant.id,

            delivery: {

              lat: near.lat + 0.02,

              lng: near.lng + 0.01

            },

            total: 350

          },

          {

            'Idempotency-Key': randomUUID()

          }

        );


        created++;

        knownOrders.add(order.id);


        // Send signed payment webhook.
        await pay(order.id);


        // Restaurant accepts order.
        await request(

          'POST',

          '/api/orders/' +
            order.id +
            '/status',

          restaurant.token,

          {
            status: 'ACCEPTED'
          }

        );


        // Record READY request start time.
        readyTimes.set(
          order.id,
          Date.now()
        );


        // Trigger asynchronous dispatch.
        await request(

          'POST',

          '/api/orders/' +
            order.id +
            '/status',

          restaurant.token,

          {
            status: 'READY'
          }

        );

        ready++;

      } catch (error) {

        note(error);

      }

    })()

  );

}


// Wait for all order submissions.
await Promise.all(submissions);


// =====================================================
// 10. WAIT FOR DELIVERY COMPLETION
// =====================================================

const end = Date.now() + 60000;

while (

  delivered < ready &&

  Date.now() < end

) {

  await sleep(250);

}


// Stop rider polling loops.
stop = true;

await Promise.all(loops);


// =====================================================
// 11. GENERATE PERFORMANCE REPORT
// =====================================================

latencies.sort(
  (a, b) => a - b
);

const p95 = latencies.length

  ? latencies[
      Math.ceil(latencies.length * 0.95) - 1
    ]

  : null;


const report = {

  requested_orders: count,

  riders: riderCount,

  creation_window_seconds: seconds,

  created,

  ready,

  assigned: assigned.size,

  delivered,

  double_assignments_observed:

    doubleAssignments,

  capacity_violations_observed:

    capacityViolations,

  max_simultaneous_active_per_rider:

    maxConcurrent,

  errors,

  ready_to_accept_p95_ms:

    p95,

  wall_seconds:

    Math.round(
      (Date.now() - start) / 1000
    )

};


console.log(

  JSON.stringify(
    report,
    null,
    2
  )

);


// Return a failure exit code if invariants fail.
if (

  errors ||

  doubleAssignments ||

  capacityViolations ||

  created !== count ||

  ready !== count ||

  assigned.size !== count ||

  delivered !== count

) {

  process.exitCode = 1;

}