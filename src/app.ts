import Fastify from 'fastify';

import jwt from '@fastify/jwt';
import swagger from '@fastify/swagger';
import swaggerUI from '@fastify/swagger-ui';
import rateLimit from '@fastify/rate-limit';

import {
  config,
  validateConfig
} from './config.ts';

import { pool } from './infra/db.ts';
import { redis } from './infra/redis.ts';

import { ApiError } from './errors.ts';

import { registerAuth } from './modules/auth.ts';
import { registerOrders } from './modules/orders.ts';
import { registerPayments } from './modules/payments.ts';
import { registerRiders } from './modules/dispatch.ts';
import { registerTracking } from './modules/tracking.ts';
import { registerSupport } from './modules/support.ts';


// =====================================================
// 1. INITIALIZE FASTIFY APPLICATION
// =====================================================

export async function buildApp(logger = true) {

  validateConfig();

  const app = Fastify({

    logger: logger

      ? {
          redact: [
            'req.headers.authorization',
            'req.headers["x-signature"]',
            'req.headers.cookie'
          ]
        }

      : false,

    bodyLimit: 256 * 1024,

    ajv: {

      customOptions: {

        coerceTypes: false,

        removeAdditional: false

      }

    }

  });


// =====================================================
// 2. CENTRALIZED ERROR HANDLING
// =====================================================

  app.setErrorHandler((error, req, reply) => {

    const err = error as {

      statusCode?: number;

      validation?: unknown;

      message?: string;

    };

    const status =

      error instanceof ApiError

        ? error.statusCode

        : err.validation

          ? 400

          : typeof err.statusCode === 'number' &&
            err.statusCode >= 400 &&
            err.statusCode < 500

            ? err.statusCode

            : 500;


    if (status >= 500) {

      req.log.error(error);

    }


    const code =

      error instanceof ApiError

        ? error.code

        : err.validation

          ? 'VALIDATION_ERROR'

          : status === 429

            ? 'RATE_LIMITED'

            : status === 500

              ? 'INTERNAL_ERROR'

              : 'BAD_REQUEST';


    return reply.code(status).send({

      error: {

        code,

        message:

          status >= 500

            ? 'Internal server error'

            : err.message ?? 'Request failed'

      },

      request_id: req.id

    });

  });


// =====================================================
// 3. HANDLE UNKNOWN ROUTES
// =====================================================

  app.setNotFoundHandler((req, reply) => {

    return reply.code(404).send({

      error: {

        code: 'NOT_FOUND',

        message: 'Route not found'

      },

      request_id: req.id

    });

  });


// =====================================================
// 4. OPENAPI DOCUMENTATION
// =====================================================

  await app.register(swagger, {

    openapi: {

      openapi: '3.1.0',

      info: {

        title: 'Tomato Live API',

        version: '1.0.0',

        description:

          'Order management, secure rider dispatch, ' +
          'payment processing, live tracking ' +
          'and grounded AI support'

      },

      components: {

        securitySchemes: {

          bearerAuth: {

            type: 'http',

            scheme: 'bearer',

            bearerFormat: 'JWT'

          }

        }

      }

    },


    transformObject: ({ openapiObject }: any) => {

      const paths = openapiObject.paths;

      const json = (
        schema: object,
        description = 'Success'
      ) => ({

        description,

        content: {

          'application/json': {
            schema
          }

        }

      });


      const id = {
        type: 'string',
        format: 'uuid'
      };

      const str = {
        type: 'string'
      };


      const errorSchema = {

        type: 'object',

        required: [
          'error',
          'request_id'
        ],

        properties: {

          error: {

            type: 'object',

            required: [
              'code',
              'message'
            ],

            properties: {

              code: str,

              message: str

            }

          },

          request_id: str

        }

      };


      const order = {

        type: 'object',

        required: [
          'id',
          'status',
          'total'
        ],

        properties: {

          id,

          status: {

            enum: [

              'PLACED',

              'ACCEPTED',

              'READY',

              'PICKED_UP',

              'DELIVERED',

              'CANCELLED'

            ]

          },

          total: {
            type: 'number'
          },

          rider_id: {
            type: ['string', 'null']
          }

        },

        additionalProperties: true

      };


      const actor = {

        type: 'object',

        required: [
          'id',
          'token'
        ],

        properties: {

          id,

          token: str

        }

      };


      // Safely attach responses to existing routes.
      function responses(
        path: string,
        method: string,
        definitions: object
      ) {

        const operation =
          paths?.[path]?.[method];

        if (operation) {

          operation.responses = {

            ...operation.responses,

            ...definitions

          };

        }

      }


// =====================================================
// 5. DOCUMENT ORDER APIs
// =====================================================

      responses('/api/orders', 'post', {

        '200': json(
          order,
          'Idempotent retry'
        ),

        '201': json(
          order,
          'Order created'
        ),

        '409': json(
          errorSchema,
          'Idempotency conflict'
        )

      });


      responses('/api/orders/{id}', 'get', {

        '200': json(order),

        '404': json(
          errorSchema,
          'Order not found'
        )

      });


      responses('/api/orders/{id}/status', 'post', {

        '200': json(order),

        '409': json(
          errorSchema,
          'Illegal transition'
        )

      });


// =====================================================
// 6. DOCUMENT EVALUATION ACTORS
// =====================================================

      responses('/api/eval/actors', 'post', {

        '200': json({

          type: 'object',

          required: [
            'riders',
            'restaurants',
            'customers'
          ],

          properties: {

            riders: {

              type: 'array',

              items: {

                ...actor,

                required: [
                  'id',
                  'token',
                  'capacity'
                ],

                properties: {

                  ...actor.properties,

                  capacity: {
                    type: 'integer'
                  }

                }

              }

            },

            restaurants: {
              type: 'array',
              items: actor
            },

            customers: {
              type: 'array',
              items: actor
            }

          }

        })

      });


// =====================================================
// 7. DOCUMENT RIDER OFFERS
// =====================================================

      responses('/api/riders/{id}/offers', 'get', {

        '200': json({

          type: 'object',

          required: ['offers'],

          properties: {

            offers: {

              type: 'array',

              items: {

                type: 'object',

                required: [
                  'offer_id',
                  'order_id'
                ],

                properties: {

                  offer_id: id,

                  order_id: id

                }

              }

            }

          }

        })

      });


      responses(
        '/api/riders/{id}/offers/{offerId}/accept',
        'post',
        {

          '200': json({

            type: 'object',

            required: [
              'offer_id',
              'order_id',
              'rider_id',
              'status'
            ],

            properties: {

              offer_id: id,

              order_id: id,

              rider_id: id,

              status: {
                const: 'ACCEPTED'
              },

              order

            }

          }),

          '409': json(
            errorSchema,
            'Offer unavailable or expired'
          )

        }
      );


// =====================================================
// 8. DOCUMENT PAYMENT WEBHOOK
// =====================================================

      const payment =
        paths?.['/api/payments/webhook']?.post;

      if (payment) {

        payment.parameters = [

          {

            name: 'X-Signature',

            in: 'header',

            required: true,

            schema: {
              type: 'string'
            }

          }

        ];


        payment.requestBody = {

          required: true,

          content: {

            'application/json': {

              schema: {

                type: 'object',

                required: [
                  'id',
                  'type',
                  'data'
                ],

                properties: {

                  id: str,

                  type: {
                    const: 'payment.succeeded'
                  },

                  data: {

                    type: 'object',

                    required: [
                      'order_id',
                      'amount'
                    ],

                    properties: {

                      order_id: id,

                      amount: {
                        type: 'number'
                      }

                    }

                  }

                }

              }

            }

          }

        };


        responses('/api/payments/webhook', 'post', {

          '200': json({

            type: 'object',

            properties: {

              received: {
                type: 'boolean'
              },

              order_id: id,

              payment_status: {
                const: 'PAID'
              }

            }

          }, 'Payment recorded'),

          '401': json(
            errorSchema,
            'Invalid signature'
          ),

          '409': json(
            errorSchema,
            'Replay or payment conflict'
          )

        });

      }


// =====================================================
// 9. DOCUMENT SSE TRACKING
// =====================================================

      responses('/api/orders/{id}/track', 'get', {

        '200': {

          description: 'Server-sent tracking events',

          content: {

            'text/event-stream': {

              schema: {
                type: 'string'
              }

            }

          }

        }

      });


// =====================================================
// 10. DOCUMENT AI SUPPORT
// =====================================================

      responses('/api/support/ask', 'post', {

        '200': json({

          type: 'object',

          required: [
            'answer',
            'order_id',
            'status',
            'delay_reason',
            'tools_used',
            'mode'
          ],

          properties: {

            answer: str,

            order_id: id,

            status: str,

            eta_minutes: {
              type: ['number', 'null']
            },

            delay_reason: str,

            tools_used: {

              type: 'array',

              items: str

            },

            mode: {

              enum: [
                'llm_tool_calling',
                'deterministic_tools'
              ]

            }

          },

          additionalProperties: true

        })

      });

      return openapiObject;

    }

  });


// =====================================================
// 11. REGISTER SWAGGER UI
// =====================================================

  await app.register(swaggerUI, {

    routePrefix: '/docs'

  });


// =====================================================
// 12. REGISTER JWT AUTHENTICATION
// =====================================================

  await app.register(jwt, {

    secret: config.jwtSecret,

    sign: {

      expiresIn: '24h'

    },

    verify: {

      algorithms: ['HS256']

    }

  });


// =====================================================
// 13. REDIS-BACKED RATE LIMITING
// =====================================================

  await app.register(rateLimit, {

    max: config.evalEnabled
      ? 30000
      : 3000,

    timeWindow: '1 minute',

    redis,

    skipOnError: false

  });


// =====================================================
// 14. ROOT ENDPOINT
// =====================================================

  app.get('/', {

    schema: {
      hide: true
    }

  }, async () => ({

    service: 'Tomato Live',

    docs: '/docs',

    health: '/health'

  }));


// =====================================================
// 15. HEALTH CHECK ENDPOINT
// =====================================================

  app.get('/health', {

    schema: {
      tags: ['Health']
    },

    config: {
      rateLimit: false
    }

  }, async (req, reply) => {

    try {

      await Promise.all([

        pool.query('SELECT 1'),

        redis.ping()

      ]);

      return {
        status: 'ok'
      };

    } catch (error) {

      req.log.error(
        error,
        'Dependency health check failed'
      );

      return reply.code(503).send({

        status: 'unavailable',

        error: {

          code: 'DEPENDENCY_UNAVAILABLE',

          message:
            'A required backend dependency is unavailable'

        },

        request_id: req.id

      });

    }

  });


// =====================================================
// 16. REGISTER ALL BUSINESS MODULES
// =====================================================

  await registerAuth(app);

  await registerOrders(app);

  await registerPayments(app);

  await registerRiders(app);

  const closeStreams =
    await registerTracking(app);

  await registerSupport(app);


// =====================================================
// 17. RETURN APPLICATION INSTANCE
// =====================================================

  return {
    app,
    closeStreams
  };

}