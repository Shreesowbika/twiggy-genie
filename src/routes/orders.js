import { Router } from 'express';
import { z } from 'zod';
import { requireAuth } from '../middleware/auth.js';
import { CommerceError } from '../services/cartService.js';
import {
  previewOrder,
  placeOrder,
  trackOrder,
  listOrders,
  cancelOrder,
} from '../services/orderService.js';
import { orderEvents } from '../services/orderSimulator.js';

const placeOrderSchema = z.object({
  confirmation_id: z.string().min(1),
  high_value_confirmed: z.boolean().optional(),
});

const cancelOrderSchema = z.object({
  reason: z.string().max(250).optional(),
});

function handleError(res, err) {
  if (err instanceof CommerceError) {
    return res.status(err.status).json({ error: err.message, code: err.code, details: err.details });
  }
  throw err;
}

export function createOrdersRouter(db) {
  const router = Router();
  const auth = requireAuth(db);

  router.post('/api/orders/preview', auth, (req, res) => {
    try {
      return res.json(previewOrder(db, req.user));
    } catch (err) {
      return handleError(res, err);
    }
  });

  router.post('/api/orders', auth, (req, res) => {
    const parsed = placeOrderSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'Invalid place_order payload', details: parsed.error.flatten() });
    }
    try {
      const order = placeOrder(db, req.user, parsed.data);
      return res.status(201).json(order);
    } catch (err) {
      return handleError(res, err);
    }
  });

  router.get('/api/orders', auth, (req, res) => {
    return res.json({ orders: listOrders(db, req.user) });
  });

  router.get('/api/orders/events/stream', auth, (req, res) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();

    const channel = `user:${req.user.id}`;
    const listener = (payload) => {
      res.write(`data: ${JSON.stringify(payload)}\n\n`);
    };
    orderEvents.on(channel, listener);

    const keepAlive = setInterval(() => {
      res.write(': keepalive\n\n');
    }, 15000);
    keepAlive.unref?.();

    req.on('close', () => {
      clearInterval(keepAlive);
      orderEvents.off(channel, listener);
    });
  });

  router.get('/api/orders/:id', auth, (req, res) => {
    try {
      return res.json(trackOrder(db, req.user, req.params.id));
    } catch (err) {
      return handleError(res, err);
    }
  });

  router.post('/api/orders/:id/cancel', auth, (req, res) => {
    const parsed = cancelOrderSchema.safeParse(req.body || {});
    const reason = parsed.success ? parsed.data.reason : undefined;
    try {
      return res.json(cancelOrder(db, req.user, req.params.id, reason));
    } catch (err) {
      return handleError(res, err);
    }
  });

  return router;
}
