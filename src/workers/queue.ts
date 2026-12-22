import { Queue, Worker } from 'bullmq';

import { config } from '../config.ts';

import {
  pool,
  transaction,
  event
} from '../infra/db.ts';

import {
  redis,
  channel,
  pruneOffline
} from '../infra/redis.ts';

import {
  dispatch,
  expire
} from '../modules/dispatch.ts';


// =====================================================
// 1. REDIS CONNECTION CONFIGURATION
// =====================================================

const url = new URL(config.redisUrl);

const connection = {
  host: url.hostname,

  port: Number(url.port || 6379),

  username: url.username
    ? decodeURIComponent(url.username)
    : undefined,

  password: url.password
    ? decodeURIComponent(url.password)
    : undefined,

  db: Number(url.pathname.slice(1) || 0),

  ...(url.protocol === 'rediss:'
    ? { tls: {} }
    : {})
};

const name = 'tomato-dispatch';


// =====================================================
// 2. INITIALIZE QUEUE AND WORKER
// =====================================================

export async function startWorkers() {

  // Producer uses bounded Redis request retries.
  const queue = new Queue(name, {

    connection: {
      ...connection,
      maxRetriesPerRequest: 2
    },

    defaultJobOptions: {

      attempts: 5,

      backoff: {
        type: 'exponential',
        delay: 500
      },

      removeOnComplete: {
        age: 86400,
        count: 100000
      },

      removeOnFail: {
        age: 604800,
        count: 10000
      }
    }
  });


  // Worker waits for Redis connectivity to recover.
  const worker = new Worker(

    name,

    async job => {

      if (job.name === 'dispatch') {

        await dispatch(job.data.orderId);

      } else if (job.name === 'expire') {

        await expire(
          job.data.orderId,
          job.data.offerId
        );

      } else {

        throw new Error(
          'Unexpected job type: ' + job.name
        );
      }
    },

    {
      connection: {
        ...connection,
        maxRetriesPerRequest: null
      },

      concurrency: 16
    }

  );


  // Worker and queue error logging.
  worker.on('failed', (job, error) => {
    console.error(
      'Job failed:',
      job?.id,
      error.message
    );
  });

  worker.on('error', error => {
    console.error(
      'Worker error:',
      error.message
    );
  });

  queue.on('error', error => {
    console.error(
      'Queue error:',
      error.message
    );
  });

  await worker.waitUntilReady();

  let stopping = false;

  let running: Promise<void> | null = null;

  let recovering: Promise<void> | null = null;


// =====================================================
// 3. TRANSACTIONAL OUTBOX RELAY
// =====================================================

  async function relay() {

    await transaction(async c => {

      // Claim only events that are ready to execute.
      const { rows } = await c.query(
        `SELECT *
         FROM outbox
         WHERE published_at IS NULL
         AND run_at <= clock_timestamp()
         ORDER BY run_at
         LIMIT 100
         FOR UPDATE SKIP LOCKED`
      );

      for (const entry of rows) {

        // Realtime tracking notification.
        if (entry.kind === 'track') {

          await redis.publish(
            channel(entry.payload.orderId),

            JSON.stringify({
              orderId: entry.payload.orderId
            })
          );

        } else {

          // Stable job ID helps prevent duplicate jobs
          // when the outbox relay retries.
          await queue.add(
            entry.kind,
            entry.payload,
            {
              jobId: entry.id
            }
          );
        }

        // Mark published only after Redis succeeds.
        await c.query(
          `UPDATE outbox
           SET published_at = clock_timestamp()
           WHERE id = $1`,
          [entry.id]
        );

      }

    });

  }


// =====================================================
// 4. RECOVERY OF STUCK DISPATCH JOBS
// =====================================================

  async function recover() {

    await transaction(async c => {

      // Allow only one recovery transaction
      // to perform the recovery scan at a time.
      const lock = await c.query(
        `SELECT pg_try_advisory_xact_lock(421740)
                AS ok`
      );

      if (!lock.rows[0].ok) {
        return;
      }

      const { rows } = await c.query(

        `SELECT o.id, p.id AS offer_id

         FROM orders o

         LEFT JOIN assignments a
           ON a.order_id = o.id

         LEFT JOIN offers p
           ON p.order_id = o.id
           AND p.status = 'PENDING'

         WHERE o.status = 'READY'

         AND a.order_id IS NULL

         AND (

           (
             p.id IS NOT NULL
             AND p.expires_at <
               clock_timestamp() - interval '5 seconds'
           )

           OR

           (
             p.id IS NULL
             AND o.ready_at <
               clock_timestamp() - interval '10 seconds'
           )

         )

         AND NOT EXISTS (

           SELECT 1

           FROM outbox e

           WHERE e.kind IN ('dispatch', 'expire')

           AND e.payload->>'orderId' = o.id::text

           AND (
             e.published_at IS NULL
             OR e.published_at >
               clock_timestamp() - interval '8 seconds'
           )

         )

         LIMIT 100`

      );

      // Recreate missing dispatch or expiration events.
      for (const row of rows) {

        await event(
          c,

          row.offer_id
            ? 'expire'
            : 'dispatch',

          {
            orderId: row.id,

            ...(row.offer_id
              ? { offerId: row.offer_id }
              : {})
          }
        );

      }

    });


    // Remove completed outbox history after two days.
    // Never delete unpublished events.
    await pool.query(

      `DELETE FROM outbox
       WHERE published_at <
         clock_timestamp() - interval '2 days'`

    );


    // Clean outdated Redis rider locations.
    // Added in the previous Redis module.
    await pruneOffline();

  }


// =====================================================
// 5. BACKGROUND POLLING
// =====================================================

  function tick() {

    if (!stopping && !running) {

      running = relay()

        .catch(error => {
          console.error(
            'Outbox relay:',
            error.message
          );
        })

        .finally(() => {
          running = null;
        });

    }

  }


  function recoveryTick() {

    if (!stopping && !recovering) {

      recovering = recover()

        .catch(error => {
          console.error(
            'Recovery:',
            error.message
          );
        })

        .finally(() => {
          recovering = null;
        });

    }

  }


  // Process pending outbox events every 150ms.
  const timer = setInterval(
    tick,
    150
  );

  // Check failed/stuck jobs every 10 seconds.
  const recoveryTimer = setInterval(
    recoveryTick,
    10000
  );

  // Start immediately without waiting for timer.
  tick();

  recoveryTick();


// =====================================================
// 6. GRACEFUL SHUTDOWN
// =====================================================

  return async () => {

    stopping = true;

    clearInterval(timer);

    clearInterval(recoveryTimer);

    // Wait for ongoing database operations.
    await Promise.all([
      running,
      recovering
    ]);

    // Finish active worker jobs.
    await worker.close();

    // Close queue connection.
    await queue.close();

  };

}