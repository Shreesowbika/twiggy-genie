import crypto from 'node:crypto';
import { Router } from 'express';
import { z } from 'zod';
import { requireAuth } from '../middleware/auth.js';
import { handleGenieTurn } from '../agent/genieAgent.js';
import { getOrCreateCart, addToCart, viewCart, CommerceError } from '../services/cartService.js';

const chatSchema = z.object({
  message: z.string(),
  session_id: z.string().optional(),
});

export function createAgentRouter(db) {
  const router = Router();
  const auth = requireAuth(db);

  router.post('/api/chat', auth, async (req, res) => {
    const parsed = chatSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'Invalid chat payload' });
    }
    const result = await handleGenieTurn(db, req.user, parsed.data);
    return res.json(result);
  });

  // G1: Streaming replies with readable tool-call trace over SSE
  router.post('/api/chat/stream', auth, async (req, res) => {
    const parsed = chatSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'Invalid chat payload' });
    }

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();

    const sendSse = (event, data) => {
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };

    try {
      const result = await handleGenieTurn(db, req.user, {
        ...parsed.data,
        onEvent: (ev) => sendSse('tool', ev),
      });

      // Stream reply in small chunks for responsive UI rendering
      const words = result.reply.split(/(\s+)/);
      for (let i = 0; i < words.length; i += 4) {
        sendSse('token', { chunk: words.slice(i, i + 4).join('') });
      }
      sendSse('done', result);
    } catch (err) {
      sendSse('error', { error: err?.message || 'Chat stream failed' });
    } finally {
      res.end();
    }
  });

  // Bonus: Group Orders via shareable link
  router.post('/api/group-cart', auth, (req, res) => {
    const cart = getOrCreateCart(db, req.user.id);
    const shareCode = `GRP_${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
    db.prepare('INSERT INTO group_carts (share_code, owner_user_id, cart_id) VALUES (?, ?, ?)').run(
      shareCode,
      req.user.id,
      cart.id
    );
    return res.status(201).json({ share_code: shareCode, share_path: `/group/${shareCode}` });
  });

  router.get('/api/group-cart/:code', (req, res) => {
    const gc = db.prepare('SELECT * FROM group_carts WHERE share_code = ?').get(req.params.code);
    if (!gc) return res.status(404).json({ error: 'Group order link not found' });
    const owner = db.prepare('SELECT * FROM users WHERE id = ?').get(gc.owner_user_id);
    const cart = viewCart(db, { ...owner, allergens: JSON.parse(owner.allergens_json || '[]') }, { includeGoals: false });
    return res.json({ share_code: gc.share_code, owner_name: owner.name, cart });
  });

  router.post('/api/group-cart/:code/items', (req, res) => {
    const gc = db.prepare('SELECT * FROM group_carts WHERE share_code = ?').get(req.params.code);
    if (!gc) return res.status(404).json({ error: 'Group order link not found' });
    const ownerRow = db.prepare('SELECT * FROM users WHERE id = ?').get(gc.owner_user_id);
    const owner = { ...ownerRow, allergens: JSON.parse(ownerRow.allergens_json || '[]') };
    try {
      const cart = addToCart(db, owner, {
        dish_id: req.body?.dish_id,
        quantity: Number(req.body?.quantity || 1),
      });
      // Keep owner's personal Diet Guard goals private in group orders
      delete cart.goal_warnings;
      return res.json({ share_code: gc.share_code, cart });
    } catch (err) {
      if (err instanceof CommerceError) {
        return res.status(err.status).json({ error: err.message, code: err.code });
      }
      throw err;
    }
  });

  return router;
}
