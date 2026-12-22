import type { FastifyInstance } from 'fastify';

import { getLlmConfig } from '../config.ts';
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

type ModelResponse = {
  choices?: {
    message?: {
      tool_calls?: {
        type?: string;
        function?: {
          name?: string;
          arguments?: string;
        };
      }[];
    };
  }[];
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

    // Find the customer's latest order if no ID
    // has been provided.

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

    // Verify ownership before contacting the AI.
    let order = await fetchOrder(orderId, p);


// =====================================================
// 3. DEFINE REAL DATA TOOLS
// =====================================================

    let snap: Snapshot | undefined;

    let reason:
      ReturnType<typeof classify> | undefined;

    // Reuse one consistent tracking snapshot
    // within the request.

    async function getSnapshot(): Promise<Snapshot> {

      if (!snap) {

        // Fetch fresh data after model selection.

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

    // Only record successfully executed tools.
    // Duplicate tool execution is prevented.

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
// 4. PROVIDER-INDEPENDENT LLM TOOL CALLING
// =====================================================

    let mode:
      'deterministic_tools' |
      'llm_tool_calling' = 'deterministic_tools';

    const llm = getLlmConfig();

    if (llm) {

      try {

        const response = await fetch(

          llm.endpoint,

          {

            method: 'POST',

            headers: {
              Authorization: 'Bearer ' + llm.apiKey,
              'Content-Type': 'application/json'
            },

            signal: AbortSignal.timeout(8000),

            body: JSON.stringify({

              model: llm.model,

              messages: [

                {
                  role: 'system',

                  content:

                    'You are a food delivery support ' +
                    'intent router. Select the appropriate ' +
                    'read-only tools for the question. ' +
                    'Never guess order status, ETA or location. ' +
                    'Use only the provided tools. ' +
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

              tool_choice: 'required',

              // GPT-OSS supports tool calling, but
              // not parallel function calling.

              parallel_tool_calls: false

            })

          }

        );


// =====================================================
// 5. HANDLE AI PROVIDER ERRORS
// =====================================================

        if (!response.ok) {

          const errorBody = await response.json()
            .catch(() => null) as {
              error?: {
                code?: unknown;
              };
            } | null;

          const rawCode = errorBody?.error?.code;

          const errorCode =

            typeof rawCode === 'string' &&
            /^[a-z0-9_-]{1,80}$/i.test(rawCode)

              ? rawCode

              : 'UNKNOWN';

          throw new Error(
            'Model HTTP ' +
            response.status +
            ' (' + errorCode + ')'
          );

        }

        const result =
          await response.json() as ModelResponse;

        const toolCalls =
          result.choices?.[0]?.message?.tool_calls;

        if (Array.isArray(toolCalls)) {

          for (const call of toolCalls.slice(0, 2)) {

            const name = call.function?.name;

            // Only execute explicitly permitted tools.
            // Model-supplied arguments are not trusted.

            if (

              typeof name === 'string' &&

              Object.hasOwn(tools, name)

            ) {

              await execute(name as ToolName);

              mode = 'llm_tool_calling';

            }

          }

        }

        if (mode !== 'llm_tool_calling') {

          throw new Error(
            'Model returned no supported tool call'
          );

        }

      } catch (error) {

        app.log.warn(

          {
            provider: llm.provider,

            message: error instanceof Error
              ? error.message
              : 'Unknown LLM error'
          },

          'AI intent router unavailable; ' +
          'using safe tool fallback'

        );

      }

    }


// =====================================================
// 6. DETERMINISTIC FALLBACK
// =====================================================

    // Ensure that both real-data tools have executed,
    // regardless of the AI provider's selection.

    await execute('get_order_status');

    await execute('classify_delay_reason');

    const snapshot = await getSnapshot();

    const delay =
      reason ?? classify(order, snapshot);


// =====================================================
// 7. GENERATE GROUNDED CUSTOMER ANSWER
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
// 8. RETURN FINAL API RESPONSE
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

      mode,

      llm_provider:

        mode === 'llm_tool_calling'

          ? llm?.provider ?? null

          : null

    };

  });

}