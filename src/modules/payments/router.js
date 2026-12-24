const express = require('express');
const { z } = require('zod');
const { AppError } = require('../../lib/errors');
const { verifyWebhookSignature } = require('./signature');

const webhookPayloadSchema = z.object({
  event_id: z.string().trim().min(1).max(200),
  order_id: z.string().uuid(),
  amount: z.number().int().min(0),
  provider: z.string().trim().min(1).max(100).default('mock-psp'),
  event_type: z.string().trim().min(1).max(100).default('payment.succeeded'),
});

function createPaymentsRouter({ pool, webhookSecret }) {
  const router = express.Router();

  // Raw body buffer is provided by express.raw() mounted in app.js before express.json().
  router.post('/webhook', async (req, res, next) => {
    try {
      const rawBody = Buffer.isBuffer(req.body) ? req.body : Buffer.from('');
      const sigResult = verifyWebhookSignature(rawBody, req.get('x-signature'), webhookSecret);
      if (!sigResult.ok) {
        return next(new AppError(401, sigResult.code, sigResult.message));
      }

      let parsedJson;
      try {
        parsedJson = JSON.parse(rawBody.toString('utf8'));
      } catch (_err) {
        return next(new AppError(400, 'INVALID_JSON', 'Webhook body contains invalid JSON'));
      }

      const payload = webhookPayloadSchema.parse(parsedJson);

      const client = await pool.connect();
      let updatedOrder;
      try {
        await client.query('BEGIN');

        // Insert event_id first inside the same transaction.
        // Unique constraint guarantees duplicate/concurrent deliveries cannot double-process.
        const eventInsert = await client.query(
          `INSERT INTO webhook_events (event_id, provider, event_type, payload)
           VALUES ($1, $2, $3, $4::jsonb)
           ON CONFLICT (event_id) DO NOTHING
           RETURNING id`,
          [payload.event_id, payload.provider, payload.event_type, JSON.stringify(payload)],
        );

        if (eventInsert.rowCount === 0) {
          await client.query('ROLLBACK');
          return next(
            new AppError(409, 'DUPLICATE_WEBHOOK', 'Webhook event has already been processed'),
          );
        }

        const orderRes = await client.query(
          `SELECT id, status, payment_status, total
           FROM orders
           WHERE id = $1`,
          [payload.order_id],
        );

        const order = orderRes.rows[0];
        if (!order) {
          await client.query('ROLLBACK');
          return next(new AppError(404, 'ORDER_NOT_FOUND', 'Order not found'));
        }

        if (payload.amount !== order.total) {
          await client.query('ROLLBACK');
          return next(
            new AppError(
              422,
              'AMOUNT_MISMATCH',
              `Payment amount ${payload.amount} does not match order total ${order.total}`,
            ),
          );
        }

        // Update payment_status only; never touch orders.status so a cancelled order is not revived.
        const updateRes = await client.query(
          `UPDATE orders
           SET payment_status = 'paid', updated_at = NOW()
           WHERE id = $1
           RETURNING id, status, payment_status, total`,
          [order.id],
        );
        updatedOrder = updateRes.rows[0];

        const eventType =
          order.status === 'CANCELLED' ? 'PAYMENT_RECEIVED_ON_CANCELLED' : 'PAYMENT_PAID';

        await client.query(
          `INSERT INTO order_events (order_id, event_type, from_status, to_status, actor_id, payload)
           VALUES ($1, $2, $3, $3, NULL, $4::jsonb)`,
          [
            order.id,
            eventType,
            order.status,
            JSON.stringify({ event_id: payload.event_id, amount: payload.amount }),
          ],
        );

        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }

      return res.status(200).json({
        received: true,
        event_id: payload.event_id,
        order_id: updatedOrder.id,
        payment_status: updatedOrder.payment_status,
        status: updatedOrder.status,
      });
    } catch (err) {
      return next(err);
    }
  });

  return router;
}

module.exports = { createPaymentsRouter, webhookPayloadSchema };
