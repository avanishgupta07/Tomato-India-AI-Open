import { pool } from '../src/infra/db.ts';
import { readFile, readdir } from 'node:fs/promises';
const dir = new URL('../migrations/', import.meta.url);
const c = await pool.connect();
try {
 await c.query('BEGIN');
 await c.query('SELECT pg_advisory_xact_lock(421739)');
 await c.query('CREATE TABLE IF NOT EXISTS schema_migrations(name text PRIMARY KEY, applied_at timestamptz DEFAULT now())');
 for (const name of (await readdir(dir)).filter(n=>n.endsWith('.sql')).sort()) {
  if ((await c.query('SELECT 1 FROM schema_migrations WHERE name=$1',[name])).rowCount) continue;
  await c.query(await readFile(new URL(name,dir),'utf8'));
  await c.query('INSERT INTO schema_migrations(name) VALUES($1)',[name]);
  console.log('Applied',name);
 }
 await c.query('COMMIT');
} catch(e) { await c.query('ROLLBACK'); console.error(e); process.exitCode=1; }
finally { c.release(); await pool.end(); }
