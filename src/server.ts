import { buildApp } from './app.ts';

import {
  config,
  validateConfig
} from './config.ts';

import { pool } from './infra/db.ts';

import { redis } from './infra/redis.ts';


// =====================================================
// 1. APPLICATION STATE
// =====================================================

let runtime:
  Awaited<ReturnType<typeof buildApp>>
  | undefined;

let closing = false;


// =====================================================
// 2. START APPLICATION
// =====================================================

async function startServer() {

  // Validate required environment variables.
  validateConfig();

  console.log('Checking backend dependencies...');

  // Verify database and Redis connectivity.
  await Promise.all([

    pool.query('SELECT 1'),

    redis.ping()

  ]);

  console.log('PostgreSQL connected');

  console.log('Redis connected');


  // Build the Fastify application.
  runtime = await buildApp();


  // Start accepting HTTP requests.
  const address = await runtime.app.listen({

    host: config.host,

    port: config.port

  });

  console.log(
    `Tomato Live API running at ${address}`
  );

  console.log('Swagger documentation: /docs');

  console.log('Health check: /health');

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
    `Shutting down Tomato Live: ${reason}`
  );


  // Force termination if cleanup hangs.
  const timeout = setTimeout(() => {

    console.error(
      'Graceful shutdown timeout exceeded'
    );

    process.exit(1);

  }, 15000);

  timeout.unref();


  try {

    // Close SSE connections first.
    if (runtime) {

      runtime.closeStreams();

      await runtime.app.close();

    }

  } catch (error) {

    console.error(
      'HTTP server shutdown failed:',
      error
    );

    exitCode = 1;

  }


  // Release database and Redis resources independently.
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
        'Resource cleanup failed:',
        result.reason
      );

      exitCode = 1;

    }

  }

  clearTimeout(timeout);

  process.exitCode = exitCode;

  console.log('Server shutdown completed');

}


// =====================================================
// 4. STARTUP ERROR HANDLING
// =====================================================

try {

  await startServer();

  process.on('SIGINT', () => {

    void shutdown('SIGINT received');

  });

  process.on('SIGTERM', () => {

    void shutdown('SIGTERM received');

  });

} catch (error) {

  console.error(
    'Failed to start Tomato Live:',
    error
  );

  await shutdown('Startup failure', 1);

  process.exit(1);

}