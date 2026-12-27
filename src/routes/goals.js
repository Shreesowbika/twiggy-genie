import { Router } from 'express';
import { z } from 'zod';
import { requireAuth } from '../middleware/auth.js';
import {
  GOAL_TYPES,
  listUserGoals,
  upsertUserGoal,
  updateUserGoal,
  deleteUserGoal,
  getWeeklyStats,
} from '../services/goalService.js';

const createGoalSchema = z.object({
  type: z.enum(GOAL_TYPES),
  limit_value: z.union([z.number(), z.string(), z.array(z.string())]),
  mode: z.enum(['gentle', 'strict']).default('gentle'),
  tone: z.enum(['neutral', 'casual']).default('neutral'),
  active: z.boolean().default(true),
});

const updateGoalSchema = z.object({
  limit_value: z.union([z.number(), z.string(), z.array(z.string())]).optional(),
  mode: z.enum(['gentle', 'strict']).optional(),
  tone: z.enum(['neutral', 'casual']).optional(),
  active: z.boolean().optional(),
});

export function createGoalsRouter(db) {
  const router = Router();
  const auth = requireAuth(db);

  router.get('/api/goals', auth, (req, res) => {
    return res.json({
      goals: listUserGoals(db, req.user.id),
      weekly_stats: getWeeklyStats(db, req.user.id),
      disclaimer: 'Diet Guard is a personal habit reminder, not medical or diet advice.',
    });
  });

  router.post('/api/goals', auth, (req, res) => {
    const parsed = createGoalSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'Invalid goal payload', details: parsed.error.flatten() });
    }
    const goal = upsertUserGoal(db, req.user.id, parsed.data);
    return res.status(201).json({ goal });
  });

  router.patch('/api/goals/:id', auth, (req, res) => {
    const parsed = updateGoalSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'Invalid goal update payload' });
    }
    const updated = updateUserGoal(db, req.user.id, req.params.id, parsed.data);
    if (!updated) {
      return res.status(404).json({ error: 'Goal not found' });
    }
    return res.json({ goal: updated });
  });

  router.delete('/api/goals/:id', auth, (req, res) => {
    const deleted = deleteUserGoal(db, req.user.id, req.params.id);
    if (!deleted) {
      return res.status(404).json({ error: 'Goal not found' });
    }
    return res.json({ deleted: true });
  });

  return router;
}
