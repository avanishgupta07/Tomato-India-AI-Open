import {
  config,
  validateConfig
} from './config.ts';

import { pool } from './infra/db.ts';

import { redis } from './infra/redis.ts';

import {
  startWorkers
} from './workers/queue.ts';


// =====================================================
// 1. WORKER STATE
// =====================================================

let stopWorkers:
  Awaited<ReturnType<typeof startWorkers>>
  | undefined;

let closing = false;


// =====================================================
// 2. START BACKGROUND WORKER
// =====================================================

async function startWorker() {

  validateConfig();

  console.log(
    'Checking worker dependencies...'
  );


  // Verify PostgreSQL and Redis connectivity.
  await Promise.all([

    pool.query('SELECT 1'),

    redis.ping()

  ]);

  console.log('Worker PostgreSQL connected');

  console.log('Worker Redis connected');


  // Initialize BullMQ, outbox relay and recovery.
  stopWorkers = await startWorkers();

  console.log('Dispatch worker ready');

  console.log(
    'Dispatch radius:',
    config.radiusKm,
    'km'
  );

  console.log(
    'Offer timeout:',
    config.offerSeconds,
    'seconds'
  );

  console.log(
    'Rider offline threshold:',
    config.offlineSeconds,
    'seconds'
  );

}


// =====================================================
// 3. GRACEFUL SHUTDOWN
// =====================================================

async function shutdown(
  reason: string,
  exitCode = 0
) {

  // Prevent duplicate shutdown execution.
  if (closing) return;

  closing = true;

  console.log(
    `Shutting down dispatch worker: ${reason}`
  );


  // Prevent indefinite shutdown.
  const timeout = setTimeout(() => {

    console.error(
      'Worker shutdown timeout exceeded'
    );

    process.exit(1);

  }, 15000);

  timeout.unref();


  try {

    // Stop accepting jobs and finish ongoing work.
    if (stopWorkers) {

      await stopWorkers();

    }

  } catch (error) {

    console.error(
      'Worker shutdown failed:',
      error
    );

    exitCode = 1;

  }


  // Close PostgreSQL and Redis independently.
  const results = await Promise.allSettled([

    pool.end(),

    (async () => {

      try {

        if (redis.status === 'ready') {

          await redis.quit();

        }

      } finally {

        redis.disconnect();

      }

    })()

  ]);


  for (const result of results) {

    if (result.status === 'rejected') {

      console.error(
        'Worker resource cleanup failed:',
        result.reason
      );

      exitCode = 1;

    }

  }

  clearTimeout(timeout);

  process.exitCode = exitCode;

  console.log('Worker shutdown completed');

}


// =====================================================
// 4. STARTUP AND SIGNAL HANDLING
// =====================================================

try {

  await startWorker();

  process.on('SIGTERM', () => {

    void shutdown('SIGTERM received');

  });

  process.on('SIGINT', () => {

    void shutdown('SIGINT received');

  });

} catch (error) {

  console.error(
    'Failed to start dispatch worker:',
    error
  );

  await shutdown('Startup failure', 1);

  process.exit(1);

}