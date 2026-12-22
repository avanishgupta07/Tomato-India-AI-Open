
import { randomUUID } from 'node:crypto';
import { pool } from '../src/infra/db.ts';
import { passwordHash } from '../src/modules/auth.ts';
import { redis } from '../src/infra/redis.ts';

const email = process.env.ADMIN_EMAIL;
const password = process.env.ADMIN_PASSWORD;

try {
  if (!email || !password || password.length < 12) {
    throw new Error(
      'Set ADMIN_EMAIL and ADMIN_PASSWORD (12+ characters)'
    );
  }

  const id = randomUUID();
  const hash = await passwordHash(password);

  await pool.query(
    `INSERT INTO actors(id, role, email, password_hash)
     VALUES($1, 'admin', $2, $3)`,
    [
      id,
      email.toLowerCase(),
      hash
    ]
  );

  console.log('Admin created:', id);

} finally {
  await pool.end();
  await redis.quit();
}
