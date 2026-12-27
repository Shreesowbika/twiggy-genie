import crypto from 'node:crypto';
import { normalizeAllergens } from '../utils/normalize.js';
import { evaluateDishEligibility } from '../utils/guardrails.js';

export const GOAL_TYPES = [
  'weekly_budget',
  'treats_per_week',
  'max_spice',
  'veg_days',
  'late_night_cutoff',
  'cut_down_allergens',
];

const TREAT_KEYWORDS = [
  'gulab jamun',
  'rasmalai',
  'kheer',
  'halwa',
  'jalebi',
  'chikki',
  'cake',
  'brownie',
  'ice cream',
  'pastry',
  'pudding',
  'kulfi',
  'ladoo',
  'barfi',
  'payasam',
  'dessert',
  'sweet',
  'tiramisu',
  'mousse',
  'mysore pak',
  'rasgulla',
];

const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
const DAY_NAMES = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];

export function isTreatDishName(name) {
  const lower = String(name || '').toLowerCase();
  return TREAT_KEYWORDS.some((kw) => lower.includes(kw));
}

/**
 * Returns IST date parts and Monday 00:00:00 IST in UTC ISO format (SQLite datetime compatible).
 */
export function getIstContext(now = new Date()) {
  const istMs = now.getTime() + IST_OFFSET_MS;
  const istDate = new Date(istMs);
  const dayIndex = istDate.getUTCDay(); // 0=Sun..6=Sat
  const dayName = DAY_NAMES[dayIndex];
  const hour = istDate.getUTCHours();
  const minute = istDate.getUTCMinutes();

  // Days since Monday (Mon=0, Tue=1, ..., Sun=6)
  const daysSinceMonday = (dayIndex + 6) % 7;
  const mondayIstMidnightMs =
    Date.UTC(istDate.getUTCFullYear(), istDate.getUTCMonth(), istDate.getUTCDate() - daysSinceMonday, 0, 0, 0);
  const mondayUtcMs = mondayIstMidnightMs - IST_OFFSET_MS;
  const weekStartSqlite = new Date(mondayUtcMs).toISOString().replace('T', ' ').slice(0, 19);

  return {
    dayName,
    hour,
    minute,
    timeMinutes: hour * 60 + minute,
    weekStartSqlite,
  };
}

function formatGoalMessage(goal, type, neutralMsg, casualMsg) {
  return goal.tone === 'casual' ? casualMsg : neutralMsg;
}

function parseLimitValue(raw) {
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

export function listUserGoals(db, userId) {
  const rows = db
    .prepare('SELECT * FROM user_goals WHERE user_id = ? ORDER BY created_at ASC')
    .all(userId);
  return rows.map((r) => ({
    id: r.id,
    user_id: r.user_id,
    type: r.type,
    limit_value: parseLimitValue(r.limit_value),
    mode: r.mode,
    tone: r.tone,
    active: Boolean(r.active),
    created_at: r.created_at,
    updated_at: r.updated_at,
  }));
}

export function upsertUserGoal(db, userId, { type, limit_value, mode = 'gentle', tone = 'neutral', active = true }) {
  if (!GOAL_TYPES.includes(type)) {
    throw new Error(`Unsupported goal type: ${type}`);
  }
  const serialized = JSON.stringify(limit_value);
  const existing = db.prepare('SELECT id FROM user_goals WHERE user_id = ? AND type = ?').get(userId, type);

  if (existing) {
    db.prepare(`
      UPDATE user_goals
      SET limit_value = ?, mode = ?, tone = ?, active = ?, updated_at = datetime('now')
      WHERE id = ?
    `).run(serialized, mode, tone, active ? 1 : 0, existing.id);
    return listUserGoals(db, userId).find((g) => g.id === existing.id);
  }

  const id = `GOAL_${crypto.randomUUID().slice(0, 8)}`;
  db.prepare(`
    INSERT INTO user_goals (id, user_id, type, limit_value, mode, tone, active)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(id, userId, type, serialized, mode, tone, active ? 1 : 0);
  return listUserGoals(db, userId).find((g) => g.id === id);
}

export function updateUserGoal(db, userId, goalId, updates) {
  const existing = db.prepare('SELECT * FROM user_goals WHERE id = ? AND user_id = ?').get(goalId, userId);
  if (!existing) return null;

  const nextLimit = updates.limit_value !== undefined ? JSON.stringify(updates.limit_value) : existing.limit_value;
  const nextMode = updates.mode ?? existing.mode;
  const nextTone = updates.tone ?? existing.tone;
  const nextActive = updates.active !== undefined ? (updates.active ? 1 : 0) : existing.active;

  db.prepare(`
    UPDATE user_goals
    SET limit_value = ?, mode = ?, tone = ?, active = ?, updated_at = datetime('now')
    WHERE id = ? AND user_id = ?
  `).run(nextLimit, nextMode, nextTone, nextActive, goalId, userId);

  return listUserGoals(db, userId).find((g) => g.id === goalId);
}

export function deleteUserGoal(db, userId, goalId) {
  const res = db.prepare('DELETE FROM user_goals WHERE id = ? AND user_id = ?').run(goalId, userId);
  return res.changes > 0;
}

export function getWeeklyStats(db, userId, now = new Date()) {
  const { weekStartSqlite } = getIstContext(now);
  const spendRow = db
    .prepare(`
      SELECT COALESCE(SUM(total_amount), 0) AS total_spent
      FROM orders
      WHERE user_id = ? AND status != 'CANCELLED' AND created_at >= ?
    `)
    .get(userId, weekStartSqlite);

  const items = db
    .prepare(`
      SELECT oi.dish_name, oi.quantity
      FROM order_items oi
      JOIN orders o ON o.id = oi.order_id
      WHERE o.user_id = ? AND o.status != 'CANCELLED' AND o.created_at >= ?
    `)
    .all(userId, weekStartSqlite);

  let treatsCount = 0;
  for (const item of items) {
    if (isTreatDishName(item.dish_name)) {
      treatsCount += Number(item.quantity || 1);
    }
  }

  return {
    week_start_ist_utc: weekStartSqlite,
    weekly_spent: Math.round(Number(spendRow?.total_spent || 0) * 100) / 100,
    treats_count: treatsCount,
  };
}

function findSafeAlternative(db, user, restaurantId, predicate) {
  if (!restaurantId) return null;
  const dishes = db.prepare('SELECT * FROM dishes WHERE restaurant_id = ? ORDER BY rating DESC').all(restaurantId);
  for (const d of dishes) {
    const elig = evaluateDishEligibility(d, user);
    if (!elig.eligible) continue;
    if (predicate(d)) {
      return { dish_id: d.id, name: d.name, price: d.price, spice_level: d.spice_level };
    }
  }
  return null;
}

/**
 * Evaluates all active Diet Guard goals for the user against the current cart and time (IST).
 * Off by default when user has no active goals.
 */
export function checkGoals(db, user, cart, now = new Date()) {
  if (!user?.id || !cart?.items?.length) {
    return [];
  }

  const goals = listUserGoals(db, user.id).filter((g) => g.active);
  if (goals.length === 0) {
    return [];
  }

  const ist = getIstContext(now);
  const stats = getWeeklyStats(db, user.id, now);
  const restaurantId = cart.restaurant?.id || null;
  const warnings = [];

  for (const goal of goals) {
    if (goal.type === 'weekly_budget') {
      const limit = Number(goal.limit_value);
      const projected = Math.round((stats.weekly_spent + Number(cart.total_amount || 0)) * 100) / 100;
      if (limit > 0 && projected > limit) {
        const alt = findSafeAlternative(db, user, restaurantId, (d) => stats.weekly_spent + d.price + 30 <= limit);
        warnings.push({
          goal_id: goal.id,
          type: goal.type,
          mode: goal.mode,
          message: formatGoalMessage(
            goal,
            goal.type,
            `This order takes your weekly food spend to ₹${projected}, above your ₹${limit} limit.`,
            `Bro, this takes you to ₹${projected}. Your weekly limit is ₹${limit}.`
          ),
          alternative: alt,
        });
      }
    } else if (goal.type === 'treats_per_week') {
      const limit = Number(goal.limit_value);
      const cartTreats = cart.items.reduce(
        (sum, i) => sum + (isTreatDishName(i.name) ? Number(i.quantity || 1) : 0),
        0
      );
      const projectedTreats = stats.treats_count + cartTreats;
      if (cartTreats > 0 && projectedTreats > limit) {
        const alt = findSafeAlternative(db, user, restaurantId, (d) => !isTreatDishName(d.name));
        warnings.push({
          goal_id: goal.id,
          type: goal.type,
          mode: goal.mode,
          message: formatGoalMessage(
            goal,
            goal.type,
            `That's dessert/treat #${projectedTreats} this week; your limit is ${limit}.`,
            `Bro, that's treat #${projectedTreats} this week; you set ${limit}.`
          ),
          alternative: alt,
        });
      }
    } else if (goal.type === 'max_spice') {
      const maxSpice = Number(goal.limit_value);
      const spicyItem = cart.items.find((i) => Number(i.spice_level) > maxSpice);
      if (spicyItem) {
        const alt = findSafeAlternative(db, user, restaurantId, (d) => Number(d.spice_level) <= maxSpice);
        warnings.push({
          goal_id: goal.id,
          type: goal.type,
          mode: goal.mode,
          message: formatGoalMessage(
            goal,
            goal.type,
            `"${spicyItem.name}" is spice level ${spicyItem.spice_level}. You wanted ${maxSpice} or below.`,
            `Bro, "${spicyItem.name}" is spice ${spicyItem.spice_level}. You wanted ${maxSpice} or below.`
          ),
          alternative: alt,
        });
      }
    } else if (goal.type === 'veg_days') {
      const days = (Array.isArray(goal.limit_value) ? goal.limit_value : [goal.limit_value]).map((d) =>
        String(d).trim().toLowerCase()
      );
      const hasNonVeg = cart.items.some((i) => i.veg_type !== 'veg');
      if (days.includes(ist.dayName) && hasNonVeg) {
        const label = ist.dayName.charAt(0).toUpperCase() + ist.dayName.slice(1);
        const alt = findSafeAlternative(db, user, restaurantId, (d) => d.veg_type === 'veg');
        warnings.push({
          goal_id: goal.id,
          type: goal.type,
          mode: goal.mode,
          message: formatGoalMessage(
            goal,
            goal.type,
            `It's ${label}, your vegetarian day. Want a veg option instead?`,
            `Bro, it's ${label}, your veg day. Want a veg option?`
          ),
          alternative: alt,
        });
      }
    } else if (goal.type === 'late_night_cutoff') {
      let cutoffMins = 22 * 60;
      const raw = String(goal.limit_value || '22:00');
      if (raw.includes(':')) {
        const [h, m] = raw.split(':').map(Number);
        cutoffMins = (h || 22) * 60 + (m || 0);
      } else {
        cutoffMins = Number(raw || 22) * 60;
      }
      if (ist.timeMinutes >= cutoffMins) {
        const hr12 = Math.floor(cutoffMins / 60) > 12 ? `${Math.floor(cutoffMins / 60) - 12} PM` : `${Math.floor(cutoffMins / 60)} AM`;
        warnings.push({
          goal_id: goal.id,
          type: goal.type,
          mode: goal.mode,
          message: formatGoalMessage(
            goal,
            goal.type,
            `It's past your ${hr12} cut-off (IST). Still want to place this order?`,
            `Bro, it's past your ${hr12} cut-off. Still hungry?`
          ),
          alternative: null,
        });
      }
    } else if (goal.type === 'cut_down_allergens') {
      const cutList = normalizeAllergens(goal.limit_value);
      const hitItems = [];
      const hitAllergens = new Set();
      for (const item of cart.items) {
        const itemAllergens = normalizeAllergens(item.allergens || []);
        for (const a of cutList) {
          if (itemAllergens.includes(a)) {
            hitItems.push(item.name);
            hitAllergens.add(a);
          }
        }
      }
      if (hitAllergens.size > 0) {
        const alt = findSafeAlternative(db, user, restaurantId, (d) => {
          const da = normalizeAllergens(JSON.parse(d.allergens_json || '[]'));
          return !cutList.some((c) => da.includes(c));
        });
        warnings.push({
          goal_id: goal.id,
          type: goal.type,
          mode: goal.mode,
          message: formatGoalMessage(
            goal,
            goal.type,
            `This has ${[...hitAllergens].join(', ')}, which you're cutting down on.`,
            `Bro, this has ${[...hitAllergens].join(', ')}, which you're cutting down.`
          ),
          alternative: alt,
        });
      }
    }
  }

  return warnings;
}
