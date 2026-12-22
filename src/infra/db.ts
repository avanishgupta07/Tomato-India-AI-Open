
import pg from 'pg';
import type { PoolClient } from 'pg';
import { randomUUID } from 'node:crypto';
import { config } from '../config.ts';

export const pool = new pg.Pool({
  connectionString: config.databaseUrl,
  max: 20,
  connectionTimeoutMillis: 5000
});
pool.on('error', (error) => {
  console.error(
    'Unexpected database pool error:',
    error.message
  );
});

export type Tx = PoolClient;

// Execute database operations atomically
export async function transaction<T>(
  fn: (c: Tx) => Promise<T>
): Promise<T> {
  const c = await pool.connect();

  try {
    await c.query('BEGIN');

    const value = await fn(c);

    await c.query('COMMIT');

    return value;
  } catch (e) {
    await c.query('ROLLBACK');
    throw e;
  } finally {
    c.release();
  }
}

// Persist asynchronous events in the transactional outbox
export async function event(
  c: Tx,
  kind: 'dispatch' | 'expire' | 'track',
  payload: object,
  delaySeconds = 0
) {
  await c.query(
    `INSERT INTO outbox(id, kind, payload, run_at)
     VALUES(
       $1, $2, $3,
       clock_timestamp() +
       $4::double precision * interval '1 second'
     )`,
    [
      randomUUID(),
      kind,
      JSON.stringify(payload),
      delaySeconds
    ]
  );
}
