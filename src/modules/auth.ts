
import type { FastifyInstance, FastifyRequest } from 'fastify';
import {
  randomBytes,
  randomUUID,
  scrypt,
  timingSafeEqual
} from 'node:crypto';
import { promisify } from 'node:util';

import { pool, transaction } from '../infra/db.ts';
import { point } from '../domain.ts';
import type { Principal, Role, Point } from '../domain.ts';
import { fail } from '../errors.ts';
import { config } from '../config.ts';
import { ping } from '../infra/redis.ts';

// JWT type definitions
declare module '@fastify/jwt' {
  interface FastifyJWT {
    payload: Principal;
    user: Principal;
  }
}

// Extract authenticated user and enforce role permissions
export function principal(
  req: FastifyRequest,
  ...roles: Role[]
): Principal {
  if (
    !req.user ||
    !req.user.sub ||
    !['customer', 'restaurant', 'rider', 'admin'].includes(
      req.user.role
    )
  ) {
    fail(401, 'UNAUTHENTICATED', 'Valid bearer token required');
  }

  if (roles.length && !roles.includes(req.user.role)) {
    fail(403, 'FORBIDDEN', 'Role is not permitted');
  }

  return req.user;
}

// JWT authentication middleware
export async function authenticate(req: FastifyRequest) {
  try {
    await req.jwtVerify();
    principal(req);
  } catch {
    fail(401, 'UNAUTHENTICATED', 'Valid bearer token required');
  }
}

// Non-blocking password hashing
const scryptAsync = promisify(scrypt);

export async function passwordHash(
  password: string
): Promise<string> {
  const salt = randomBytes(16).toString('hex');

  const derivedKey = await scryptAsync(
    password,
    salt,
    64
  ) as Buffer;

  return salt + ':' + derivedKey.toString('hex');
}

// Secure password verification
export async function passwordValid(
  password: string,
  hash: string | null
): Promise<boolean> {
  if (!hash) return false;

  const [salt, key] = hash.split(':');

  if (!salt || !key) return false;

  const actual = await scryptAsync(
    password,
    salt,
    64
  ) as Buffer;

  const expected = Buffer.from(key, 'hex');

  return actual.length === expected.length &&
    timingSafeEqual(actual, expected);
}

// Request validation schemas
const authBody = {
  type: 'object',
  required: ['email', 'password'],
  properties: {
    email: {
      type: 'string',
      format: 'email',
      maxLength: 254
    },
    password: {
      type: 'string',
      minLength: 8,
      maxLength: 128
    }
  },
  additionalProperties: false
};

export const bearer = [{ bearerAuth: [] }];

export const idParam = {
  type: 'object',
  required: ['id'],
  properties: {
    id: { type: 'string' }
  }
};

export const locationSchema = {
  type: 'object',
  required: ['lat', 'lng'],
  properties: {
    lat: {
      type: 'number',
      minimum: -85.05112878,
      maximum: 85.05112878
    },
    lng: {
      type: 'number',
      minimum: -180,
      maximum: 180
    }
  },
  additionalProperties: false
};

// Authentication and actor routes
export async function registerAuth(app: FastifyInstance) {

  // Customer registration
  app.post(
    '/api/auth/register',
    {
      schema: {
        tags: ['Auth'],
        body: authBody
      },
      config: {
        rateLimit: {
          max: 10,
          timeWindow: '1 minute'
        }
      }
    },
    async (req, reply) => {
      const b = req.body as any;
      const id = randomUUID();
      const hash = await passwordHash(b.password);

      try {
        await pool.query(
          `INSERT INTO actors(id, role, email, password_hash)
           VALUES($1, 'customer', $2, $3)`,
          [
            id,
            b.email.toLowerCase(),
            hash
          ]
        );
      } catch (e: any) {
        if (e.code === '23505') {
          fail(409, 'EMAIL_EXISTS', 'Email already registered');
        }

        throw e;
      }

      return reply.code(201).send({
        id,
        role: 'customer',
        token: app.jwt.sign({
          sub: id,
          role: 'customer'
        })
      });
    }
  );

  // User login
  app.post(
    '/api/auth/login',
    {
      schema: {
        tags: ['Auth'],
        body: authBody
      },
      config: {
        rateLimit: {
          max: 20,
          timeWindow: '1 minute'
        }
      }
    },
    async (req) => {
      const b = req.body as any;

      const a = (
        await pool.query(
          'SELECT * FROM actors WHERE email=$1',
          [b.email.toLowerCase()]
        )
      ).rows[0];

      if (!a || !(await passwordValid(b.password, a.password_hash))) {
        fail(
          401,
          'INVALID_CREDENTIALS',
          'Email or password is incorrect'
        );
      }

      return {
        id: a.id,
        role: a.role,
        token: app.jwt.sign({
          sub: a.id,
          role: a.role
        })
      };
    }
  );

  // Admin actor provisioning
  app.post(
    '/api/admin/actors',
    {
      preHandler: authenticate,
      schema: {
        tags: ['Auth'],
        security: bearer,
        body: {
          type: 'object',
          required: ['role', 'email', 'password'],
          properties: {
            role: {
              enum: [
                'customer',
                'restaurant',
                'rider',
                'admin'
              ]
            },
            email: {
              type: 'string',
              format: 'email',
              maxLength: 254
            },
            password: {
              type: 'string',
              minLength: 8,
              maxLength: 128
            },
            location: locationSchema,
            capacity: {
              type: 'integer',
              minimum: 1,
              maximum: 20
            }
          }
        }
      }
    },
    async (req, reply) => {
      principal(req, 'admin');

      const b = req.body as any;
      const id = randomUUID();

      const loc: Point | null = b.location
        ? point(b.location)
        : null;

      if (b.role === 'restaurant' && !loc) {
        fail(
          400,
          'LOCATION_REQUIRED',
          'Restaurant location required'
        );
      }

      // Hash before opening database transaction
      const hash = await passwordHash(b.password);

      try {
        await transaction(async (c) => {

          await c.query(
            `INSERT INTO actors(
              id,
              role,
              email,
              password_hash,
              lat,
              lng
            )
            VALUES($1, $2, $3, $4, $5, $6)`,
            [
              id,
              b.role,
              b.email.toLowerCase(),
              hash,
              loc?.lat ?? null,
              loc?.lng ?? null
            ]
          );

          if (b.role === 'rider') {
            await c.query(
              'INSERT INTO riders(id, capacity) VALUES($1, $2)',
              [id, b.capacity ?? 2]
            );
          }
        });
      } catch (e: any) {
        if (e.code === '23505') {
          fail(409, 'EMAIL_EXISTS', 'Email already registered');
        }

        throw e;
      }

      if (b.role === 'rider' && loc) {
        await ping(id, loc);
      }

      return reply.code(201).send({
        id,
        role: b.role
      });
    }
  );

  // Mandatory AccioJob evaluation hook
  app.post(
    '/api/eval/actors',
    {
      schema: {
        tags: ['Evaluation'],
        body: {
          type: 'object',
          required: [
            'riders',
            'restaurants',
            'customers',
            'near',
            'rider_capacity'
          ],
          properties: {
            riders: {
              type: 'integer',
              minimum: 0,
              maximum: 1000
            },
            restaurants: {
              type: 'integer',
              minimum: 0,
              maximum: 1000
            },
            customers: {
              type: 'integer',
              minimum: 0,
              maximum: 1000
            },
            near: locationSchema,
            rider_capacity: {
              type: 'integer',
              minimum: 1,
              maximum: 20
            }
          }
        }
      },
      config: {
        rateLimit: {
          max: 30,
          timeWindow: '1 minute'
        }
      }
    },
    async (req) => {

      if (!config.evalEnabled) {
        fail(404, 'NOT_FOUND', 'Evaluation hooks disabled');
      }

      const b = req.body as any;
      const near = point(b.near);

      const riders = Array.from(
        { length: b.riders },
        () => ({
          id: randomUUID(),
          capacity: b.rider_capacity
        })
      );

      const restaurants = Array.from(
        { length: b.restaurants },
        () => ({
          id: randomUUID()
        })
      );

      const customers = Array.from(
        { length: b.customers },
        () => ({
          id: randomUUID()
        })
      );

      // Bulk-create evaluation actors atomically
      await transaction(async (c) => {

        const all = [
          ...riders.map((a) => ({ ...a, role: 'rider' })),
          ...restaurants.map((a) => ({ ...a, role: 'restaurant' })),
          ...customers.map((a) => ({ ...a, role: 'customer' }))
        ];

        if (all.length) {
          await c.query(
            `INSERT INTO actors(id, role, lat, lng)
             SELECT x.id, x.role, $2, $3
             FROM jsonb_to_recordset($1::jsonb)
             AS x(id uuid, role text)`,
            [
              JSON.stringify(all),
              near.lat,
              near.lng
            ]
          );
        }

        if (riders.length) {
          await c.query(
            `INSERT INTO riders(id, capacity)
             SELECT x.id, x.capacity
             FROM jsonb_to_recordset($1::jsonb)
             AS x(id uuid, capacity integer)`,
            [JSON.stringify(riders)]
          );
        }
      });

      // Initialize rider locations in Redis
      await Promise.all(
        riders.map((a) => ping(a.id, near))
      );

      // Generate actor-specific JWT tokens
      const sign = (id: string, role: Role) =>
        app.jwt.sign({
          sub: id,
          role
        });

      // Preserve exact evaluation response contract
      return {
        riders: riders.map((a) => ({
          ...a,
          token: sign(a.id, 'rider')
        })),
        restaurants: restaurants.map((a) => ({
          ...a,
          token: sign(a.id, 'restaurant')
        })),
        customers: customers.map((a) => ({
          ...a,
          token: sign(a.id, 'customer')
        }))
      };
    }
  );
}
