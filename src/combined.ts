import { buildApp } from './app.ts';

import {
  config,
  validateConfig
} from './config.ts';

import { pool } from './infra/db.ts';
import { redis } from './infra/redis.ts';

import { startWorkers } from './workers/queue.ts';

async function main() {

  validateConfig();

  // Verify infrastructure connections.
  await Promise.all([
    pool.query('SELECT 1'),
    redis.ping()
  ]);

  // Initialize HTTP API and tracking gateway.
  const { app, closeStreams } = await buildApp();

  // Start asynchronous background dispatch.
  const stopWorkers = await startWorkers();

  let closing = false;

  async function shutdown(exitCode = 0) {

    if (closing) {
      return;
    }

    closing = true;

    console.log('Shutting down Tomato Live...');

    closeStreams();

    const services = await Promise.allSettled([
      app.close(),
      stopWorkers()
    ]);

    const connections = await Promise.allSettled([
      pool.end(),
      redis.quit()
    ]);

    const failed = [
      ...services,
      ...connections
    ].some(result => result.status === 'rejected');

    process.exitCode = failed ? 1 : exitCode;

    console.log('Tomato Live stopped');

  }

  process.once('SIGINT', () => {
    void shutdown();
  });

  process.once('SIGTERM', () => {
    void shutdown();
  });

  try {

    // Accept HTTP traffic only after initialization.
    await app.listen({
      host: config.host,
      port: config.port
    });

    console.log('Tomato Live API ready');

    console.log(
      'Dispatch worker ready, radius',
      config.radiusKm,
      'km'
    );

  } catch (error) {

    console.error('API startup failed:', error);

    await shutdown(1);

  }

}

main().catch(error => {

  console.error('Tomato Live startup failed:', error);

  process.exit(1);

});