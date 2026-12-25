import { Router } from 'express';
import { z } from 'zod';
import { requireAuth } from '../middleware/auth.js';
import {
  viewCart,
  addToCart,
  updateCartItemQuantity,
  clearCart,
  CommerceError,
} from '../services/cartService.js';

const addItemSchema = z.object({
  dish_id: z.string().min(1),
  quantity: z.number().int().min(1).max(50).default(1),
  replace_cart: z.boolean().optional(),
});

const updateItemSchema = z.object({
  quantity: z.number().int().max(50),
});

function handleError(res, err) {
  if (err instanceof CommerceError) {
    return res.status(err.status).json({ error: err.message, code: err.code, details: err.details });
  }
  throw err;
}

export function createCartRouter(db) {
  const router = Router();
  const auth = requireAuth(db);

  router.get('/api/cart', auth, (req, res) => {
    return res.json(viewCart(db, req.user));
  });

  router.post('/api/cart/items', auth, (req, res) => {
    const parsed = addItemSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'Invalid add-to-cart payload', details: parsed.error.flatten() });
    }
    try {
      const cart = addToCart(db, req.user, parsed.data);
      return res.json(cart);
    } catch (err) {
      return handleError(res, err);
    }
  });

  router.patch('/api/cart/items/:dishId', auth, (req, res) => {
    const parsed = updateItemSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'Invalid quantity payload' });
    }
    try {
      const cart = updateCartItemQuantity(db, req.user, req.params.dishId, parsed.data.quantity);
      return res.json(cart);
    } catch (err) {
      return handleError(res, err);
    }
  });

  router.delete('/api/cart/items/:dishId', auth, (req, res) => {
    try {
      const cart = updateCartItemQuantity(db, req.user, req.params.dishId, 0);
      return res.json(cart);
    } catch (err) {
      return handleError(res, err);
    }
  });

  router.delete('/api/cart', auth, (req, res) => {
    return res.json(clearCart(db, req.user));
  });

  return router;
}
