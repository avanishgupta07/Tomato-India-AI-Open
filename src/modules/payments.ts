import type { FastifyInstance } from 'fastify';
import { config } from '../config.ts';
import { transaction, event } from '../infra/db.ts';
import { verifySignature, cents } from '../domain.ts';
import { fail, requireId } from '../errors.ts';
import { lockedOrder } from './orders.ts';

function isRecord(
  value: unknown
): value is Record<string, unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value)
  );
}

function parsePaymentEvent(raw: Buffer) {
  let body: unknown;

  try {
    body = JSON.parse(raw.toString('utf8'));
  } catch {
    fail(400, 'INVALID_JSON', 'Malformed JSON');
  }

  if (
    !isRecord(body) ||
    typeof body.id !== 'string' ||
    body.id.length === 0 ||
    body.id.length > 200 ||
    body.id.trim() !== body.id ||
    /[\u0000-\u001f\u007f]/.test(body.id) ||
    body.type !== 'payment.succeeded' ||
    !isRecord(body.data)
  ) {
    fail(
      400,
      'INVALID_EVENT',
      'Expected a payment.succeeded event'
    );
  }

  return {
    eventId: body.id,
    orderId: requireId(body.data.order_id),
    amount: cents(body.data.amount)
  };
}

export async function registerPayments(
  app: FastifyInstance
) {
  await app.register(async scope => {

    // Preserve the original raw JSON bytes.
    scope.removeContentTypeParser('application/json');

    scope.addContentTypeParser(
      'application/json',
      { parseAs: 'buffer' },
      (_req, body, done) => done(null, body)
    );

    scope.post('/api/payments/webhook', {
      schema: {
        tags: ['Payments'],
        description:
          'Signed payment.succeeded webhook. ' +
          'X-Signature contains t=<unix seconds>,' +
          'v1=<hex HMAC-SHA256>.'
      }
    }, async req => {

      if (!Buffer.isBuffer(req.body)) {
        fail(
          400,
          'INVALID_BODY',
          'Expected application/json'
        );
      }

      // Verify signature before parsing the event.
      verifySignature(
        req.body,
        req.headers['x-signature'],
        config.webhookSecret
      );

      const {
        eventId,
        orderId,
        amount
      } = parsePaymentEvent(req.body);

      return transaction(async c => {

        // Serialize payment and order status updates.
        const order = await lockedOrder(c, orderId);

        // Prevent duplicate payment events.
        const inserted = await c.query(
          `INSERT INTO payment_events(id, order_id, amount)
           VALUES ($1, $2, $3)
           ON CONFLICT(id) DO NOTHING
           RETURNING id`,
          [eventId, orderId, amount / 100]
        );

        if (!inserted.rowCount) {
          fail(
            409,
            'WEBHOOK_REPLAY',
            'Event already processed'
          );
        }

        // Verify expected order amount.
        if (amount !== cents(Number(order.total))) {
          fail(
            409,
            'AMOUNT_MISMATCH',
            'Payment does not equal order total'
          );
        }

        // Reject payment for cancelled orders.
        if (order.status === 'CANCELLED') {
          fail(
            409,
            'ORDER_CANCELLED',
            'Order cancelled; payment requires reconciliation'
          );
        }

        // Prevent a second successful payment.
        if (order.payment_status !== 'PENDING') {
          fail(
            409,
            'ALREADY_PAID',
            'Order already paid'
          );
        }

        await c.query(
          `UPDATE orders
           SET payment_status = 'PAID',
               updated_at = clock_timestamp()
           WHERE id = $1`,
          [orderId]
        );

        // Publish tracking through the transactional outbox.
        await event(c, 'track', { orderId });

        return {
          received: true,
          order_id: orderId,
          payment_status: 'PAID'
        };
      });
    });
  });
}