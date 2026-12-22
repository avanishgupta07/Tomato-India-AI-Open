import type { FastifyInstance } from 'fastify';

import { config } from '../config.ts';

import { pool } from '../infra/db.ts';

import { fetchOrder } from './orders.ts';

import { trackingSnapshot } from './tracking.ts';

import { classify } from './support-reason.ts';

import {
  authenticate,
  bearer,
  principal
} from './auth.ts';

import {
  requireId,
  fail
} from '../errors.ts';

export { classify } from './support-reason.ts';

type Snapshot = Awaited<
  ReturnType<typeof trackingSnapshot>
>;

type SupportRequest = {

  order_id?: string;

  orderId?: string;

  question?: string;

  message?: string;

};


// =====================================================
// 1. REGISTER AI SUPPORT API
// =====================================================

export async function registerSupport(
  app: FastifyInstance
) {

  app.post('/api/support/ask', {

    preHandler: authenticate,

    schema: {

      tags: ['Support'],

      security: bearer,

      body: {

        type: 'object',

        properties: {

          order_id: {
            type: 'string'
          },

          orderId: {
            type: 'string'
          },

          question: {
            type: 'string',
            minLength: 1,
            maxLength: 1000
          },

          message: {
            type: 'string',
            minLength: 1,
            maxLength: 1000
          }

        },

        additionalProperties: false

      }

    }

  }, async req => {


// =====================================================
// 2. AUTHENTICATION AND INPUT VALIDATION
// =====================================================

    const p = principal(

      req,

      'customer',

      'restaurant',

      'admin'

    );

    const body = req.body as SupportRequest;

    const question =
      body.question ?? body.message;

    if (
      typeof question !== 'string' ||
      !question.trim()
    ) {

      fail(
        400,
        'QUESTION_REQUIRED',
        'Provide question or message'
      );

    }

    let id = body.order_id ?? body.orderId;


    // If no ID is provided, find the customer's
    // most recent order.
    if (!id && p.role === 'customer') {

      id = (

        await pool.query(

          `SELECT id
           FROM orders
           WHERE customer_id = $1
           ORDER BY created_at DESC
           LIMIT 1`,

          [p.sub]

        )

      ).rows[0]?.id;

    }

    if (!id) {

      fail(
        404,
        'ORDER_NOT_FOUND',
        'Specify an accessible order'
      );

    }

    const orderId = requireId(id);


    // Verify ownership before contacting the model.
    let order = await fetchOrder(orderId, p);


// =====================================================
// 3. DEFINE REAL DATA TOOLS
// =====================================================

    let snap: Snapshot | undefined;

    let reason:
      ReturnType<typeof classify> | undefined;


    // Reuse one tracking snapshot within this request.
    async function getSnapshot(): Promise<Snapshot> {

      if (!snap) {

        // Refresh order data after the model's response.
        order = await fetchOrder(orderId, p);

        snap = await trackingSnapshot(order);

      }

      return snap;

    }

    const tools = {

      get_order_status: async () => {

        return getSnapshot();

      },

      classify_delay_reason: async () => {

        const snapshot = await getSnapshot();

        return classify(order, snapshot);

      }

    };

    type ToolName = keyof typeof tools;

    const calls: ToolName[] = [];


    // Record a tool only after successful execution.
    async function execute(name: ToolName) {

      if (calls.includes(name)) {

        return;

      }

      if (name === 'get_order_status') {

        await tools.get_order_status();

      } else {

        reason =
          await tools.classify_delay_reason();

      }

      calls.push(name);

    }


// =====================================================
// 4. OPENAI FUNCTION CALLING
// =====================================================

    let mode = 'deterministic_tools';

    if (config.openaiKey) {

      try {

        const response = await fetch(

          'https://api.openai.com/v1/chat/completions',

          {

            method: 'POST',

            headers: {

              Authorization:
                'Bearer ' + config.openaiKey,

              'Content-Type': 'application/json'

            },

            signal: AbortSignal.timeout(8000),

            body: JSON.stringify({

              model: config.model,

              messages: [

                {

                  role: 'system',

                  content:

                    'You are a food delivery support ' +
                    'intent router. Select the appropriate ' +
                    'read-only tools for the question. ' +
                    'Never guess order status or location. ' +
                    'Tools are scoped to the authenticated order.'

                },

                {

                  role: 'user',

                  content: question

                }

              ],

              tools: Object.keys(tools).map(name => ({

                type: 'function',

                function: {

                  name,

                  description:

                    name === 'get_order_status'

                      ? 'Get the current authorized order ' +
                        'status, rider location and ETA'

                      : 'Classify operational delay using ' +
                        'authorized order data',

                  parameters: {

                    type: 'object',

                    properties: {},

                    additionalProperties: false

                  }

                }

              })),

              tool_choice: 'required'

            })

          }

        );


        if (!response.ok) {

          throw new Error(
            'Model HTTP ' + response.status
          );

        }

        const result = await response.json() as any;

        const toolCalls =

          result.choices?.[0]
            ?.message?.tool_calls;

        if (Array.isArray(toolCalls)) {

          for (const call of toolCalls.slice(0, 2)) {

            const name = call.function?.name;

            if (

              typeof name === 'string' &&

              Object.hasOwn(tools, name)

            ) {

              await execute(name as ToolName);

              mode = 'llm_tool_calling';

            }

          }

        }

      } catch (error) {

        app.log.warn(

          {
            message: (error as Error).message
          },

          'AI intent router unavailable; ' +
          'using safe tool fallback'

        );

      }

    }


// =====================================================
// 5. DETERMINISTIC FALLBACK
// =====================================================

    await execute('get_order_status');

    await execute('classify_delay_reason');

    const snapshot = await getSnapshot();

    const delay =
      reason ?? classify(order, snapshot);


// =====================================================
// 6. GENERATE GROUNDED CUSTOMER ANSWER
// =====================================================

    let answer: string;

    if (order.status === 'DELIVERED') {

      answer = 'Your order has been delivered.';

    } else if (order.status === 'CANCELLED') {

      answer = 'Your order has been cancelled.';

    } else {

      answer =
        'Your order status is ' +
        order.status +
        '. ' +
        delay.detail;

      if (delay.late) {

        answer +=
          ' The promised delivery time has passed.';

      }

      if (snapshot.eta_minutes !== null) {

        answer +=
          ' Estimated arrival in ' +
          snapshot.eta_minutes +
          ' minutes (approximate).';

      } else {

        answer +=
          ' A reliable ETA is not available yet.';

      }

    }


// =====================================================
// 7. RETURN FINAL API RESPONSE
// =====================================================

    return {

      answer,

      order_id: order.id,

      status: order.status,

      eta_minutes: snapshot.eta_minutes,

      rider_location: snapshot.rider_location,

      delay_reason: delay.code,

      delay,

      tools_used: calls,

      mode

    };

  });

}