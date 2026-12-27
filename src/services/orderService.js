import crypto from 'node:crypto';
import { config } from '../config.js';
import { evaluateDishEligibility } from '../utils/guardrails.js';
import {
  CommerceError,
  viewCart,
  getOrCreateCart,
  invalidateCartConfirmations,
} from './cartService.js';
import { startOrderSimulation, stopOrderSimulation, orderEvents } from './orderSimulator.js';
import { checkGoals } from './goalService.js';

function computeCartHash(cart) {
  const normalized = {
    restaurant_id: cart.restaurant?.id || null,
    items: [...cart.items]
      .sort((a, b) => a.dish_id.localeCompare(b.dish_id))
      .map((i) => `${i.dish_id}:${i.quantity}:${i.unit_price}`),
  };
  return crypto.createHash('sha256').update(JSON.stringify(normalized)).digest('hex');
}

function revalidateCartForUser(db, user, cart) {
  if (!cart.items.length || !cart.restaurant) {
    throw new CommerceError('EMPTY_CART', 'Your cart is empty. Add at least one dish before previewing an order.');
  }

  const restaurant = db.prepare('SELECT * FROM restaurants WHERE id = ?').get(cart.restaurant.id);
  if (!restaurant || !restaurant.is_open) {
    throw new CommerceError(
      'RESTAURANT_CLOSED',
      `Restaurant ${cart.restaurant.name} is currently closed and cannot accept orders.`
    );
  }

  for (const item of cart.items) {
    const dish = db.prepare('SELECT * FROM dishes WHERE id = ?').get(item.dish_id);
    if (!dish) {
      throw new CommerceError('DISH_NOT_FOUND', `Dish ${item.dish_id} is no longer available.`);
    }
    const elig = evaluateDishEligibility(dish, user);
    if (!elig.diet_compatible) {
      throw new CommerceError(
        'DIET_VIOLATION',
        `Dish "${dish.name}" violates your "${user.diet}" dietary profile.`
      );
    }
    if (!elig.allergen_safe) {
      throw new CommerceError(
        'ALLERGEN_VIOLATION',
        `Dish "${dish.name}" contains conflicting allergen(s): ${elig.conflicting_allergens.join(', ')}.`
      );
    }
  }
}

export function previewOrder(db, user, { now } = {}) {
  const cart = viewCart(db, user, { includeGoals: false });
  revalidateCartForUser(db, user, cart);

  const goalWarnings = checkGoals(db, user, cart, now);
  const strictViolations = goalWarnings.filter((w) => w.mode === 'strict');
  if (strictViolations.length > 0) {
    throw new CommerceError(
      'GOAL_LIMIT',
      strictViolations.map((w) => w.message).join(' '),
      400,
      { goal_warnings: goalWarnings }
    );
  }

  const cartHash = computeCartHash(cart);
  invalidateCartConfirmations(db, cart.cart_id);

  const confirmationId = `CONF_${crypto.randomUUID()}`;
  const expiresAt = new Date(Date.now() + config.confirmationTtlSeconds * 1000).toISOString();
  const requiresHighValue = cart.total_amount > config.highValueThresholdInr ? 1 : 0;

  db.prepare(`
    INSERT INTO confirmations (
      id, user_id, cart_id, restaurant_id, cart_snapshot_json, cart_hash,
      total_amount, requires_high_value_confirm, expires_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    confirmationId,
    user.id,
    cart.cart_id,
    cart.restaurant.id,
    JSON.stringify(cart),
    cartHash,
    cart.total_amount,
    requiresHighValue,
    expiresAt
  );

  return {
    confirmation_id: confirmationId,
    expires_at: expiresAt,
    cart,
    requires_high_value_confirm: Boolean(requiresHighValue),
    high_value_message: requiresHighValue
      ? `Order total ₹${cart.total_amount} exceeds ₹${config.highValueThresholdInr}. Explicit second confirmation is required.`
      : null,
    exceeds_budget: cart.exceeds_budget,
    budget_message: cart.exceeds_budget
      ? `Order total ₹${cart.total_amount} exceeds your default budget of ₹${user.default_budget}.`
      : null,
    goal_warnings: goalWarnings,
  };
}

export function placeOrder(db, user, { confirmation_id, high_value_confirmed = false, simulator_step_ms } = {}) {
  if (!confirmation_id || typeof confirmation_id !== 'string') {
    throw new CommerceError('MISSING_CONFIRMATION_ID', 'A valid confirmation_id from preview_order is required.');
  }

  const conf = db.prepare('SELECT * FROM confirmations WHERE id = ?').get(confirmation_id);
  if (!conf) {
    throw new CommerceError('INVALID_CONFIRMATION', 'Confirmation ID is invalid or does not exist.');
  }
  if (conf.user_id !== user.id) {
    throw new CommerceError('CONFIRMATION_USER_MISMATCH', 'Confirmation ID does not belong to the authenticated user.', 403);
  }
  if (conf.used_at) {
    throw new CommerceError('CONFIRMATION_ALREADY_USED', 'Confirmation ID has already been used.');
  }
  if (conf.invalidated_at) {
    throw new CommerceError('CONFIRMATION_INVALIDATED', 'Confirmation ID was invalidated because the cart changed. Call preview_order again.');
  }
  if (new Date(conf.expires_at).getTime() < Date.now()) {
    throw new CommerceError('CONFIRMATION_EXPIRED', 'Confirmation ID has expired. Call preview_order again.');
  }

  const cart = viewCart(db, user);
  revalidateCartForUser(db, user, cart);

  const currentHash = computeCartHash(cart);
  if (currentHash !== conf.cart_hash) {
    throw new CommerceError('CART_CHANGED', 'Cart contents changed since preview_order. Call preview_order again.');
  }

  if (conf.requires_high_value_confirm && !high_value_confirmed) {
    throw new CommerceError(
      'HIGH_VALUE_CONFIRMATION_REQUIRED',
      `Order total ₹${cart.total_amount} exceeds ₹${config.highValueThresholdInr}. Please explicitly confirm high_value_confirmed=true to place this order.`
    );
  }

  const orderId = `ORD_${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
  const deliveryAddress = user.address || `Central ${user.city}`;

  db.exec('BEGIN');
  try {
    const updateConf = db
      .prepare(`UPDATE confirmations SET used_at = datetime('now') WHERE id = ? AND used_at IS NULL`)
      .run(conf.id);
    if (updateConf.changes === 0) {
      throw new CommerceError('CONFIRMATION_ALREADY_USED', 'Confirmation ID has already been used.');
    }

    db.prepare(`
      INSERT INTO orders (
        id, user_id, restaurant_id, confirmation_id, status,
        subtotal, delivery_fee, taxes, total_amount, eta_minutes, delivery_address
      ) VALUES (?, ?, ?, ?, 'PLACED', ?, ?, ?, ?, ?, ?)
    `).run(
      orderId,
      user.id,
      cart.restaurant.id,
      conf.id,
      cart.subtotal,
      cart.delivery_fee,
      cart.taxes,
      cart.total_amount,
      cart.eta_minutes,
      deliveryAddress
    );

    const insertOrderItem = db.prepare(`
      INSERT INTO order_items (id, order_id, dish_id, dish_name, quantity, unit_price)
      VALUES (?, ?, ?, ?, ?, ?)
    `);
    for (const item of cart.items) {
      insertOrderItem.run(
        `OI_${crypto.randomUUID()}`,
        orderId,
        item.dish_id,
        item.name,
        item.quantity,
        item.unit_price
      );
    }

    const userCart = getOrCreateCart(db, user.id);
    db.prepare('DELETE FROM cart_items WHERE cart_id = ?').run(userCart.id);
    db.prepare(`UPDATE carts SET restaurant_id = NULL, updated_at = datetime('now') WHERE id = ?`).run(userCart.id);

    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }

  const order = trackOrder(db, user, orderId);
  orderEvents.emit(`user:${user.id}`, {
    type: 'order_status',
    order_id: orderId,
    status: 'PLACED',
    timestamp: new Date().toISOString(),
  });
  startOrderSimulation(db, orderId, user.id, simulator_step_ms);

  return order;
}

export function trackOrder(db, user, orderId) {
  const order = db.prepare(`
    SELECT o.*, r.name AS restaurant_name, r.city AS restaurant_city
    FROM orders o
    JOIN restaurants r ON r.id = o.restaurant_id
    WHERE o.id = ?
  `).get(orderId);

  if (!order) {
    throw new CommerceError('ORDER_NOT_FOUND', `Order ${orderId} not found.`, 404);
  }
  if (order.user_id !== user.id) {
    throw new CommerceError('FORBIDDEN', 'You do not have permission to access this order.', 403);
  }

  const items = db.prepare('SELECT dish_id, dish_name, quantity, unit_price FROM order_items WHERE order_id = ?').all(order.id);
  return {
    id: order.id,
    user_id: order.user_id,
    restaurant_id: order.restaurant_id,
    restaurant_name: order.restaurant_name,
    restaurant_city: order.restaurant_city,
    status: order.status,
    subtotal: order.subtotal,
    delivery_fee: order.delivery_fee,
    taxes: order.taxes,
    total_amount: order.total_amount,
    eta_minutes: order.eta_minutes,
    delivery_address: order.delivery_address,
    items,
    created_at: order.created_at,
    updated_at: order.updated_at,
  };
}

export function listOrders(db, user) {
  const rows = db.prepare(`
    SELECT o.*, r.name AS restaurant_name, r.city AS restaurant_city
    FROM orders o
    JOIN restaurants r ON r.id = o.restaurant_id
    WHERE o.user_id = ?
    ORDER BY o.created_at DESC
  `).all(user.id);

  return rows.map((order) => ({
    id: order.id,
    restaurant_id: order.restaurant_id,
    restaurant_name: order.restaurant_name,
    status: order.status,
    total_amount: order.total_amount,
    eta_minutes: order.eta_minutes,
    created_at: order.created_at,
    items: db.prepare('SELECT dish_id, dish_name, quantity, unit_price FROM order_items WHERE order_id = ?').all(order.id),
  }));
}

export function cancelOrder(db, user, orderId, reason = 'User requested cancellation') {
  const order = trackOrder(db, user, orderId);
  const cancellableStates = new Set(['PLACED', 'ACCEPTED']);
  if (!cancellableStates.has(order.status)) {
    throw new CommerceError(
      'CANNOT_CANCEL_ORDER',
      `Order ${orderId} cannot be cancelled because its status is ${order.status}. Only PLACED or ACCEPTED orders can be cancelled.`
    );
  }

  stopOrderSimulation(orderId);
  db.prepare(`UPDATE orders SET status = 'CANCELLED', updated_at = datetime('now') WHERE id = ?`).run(orderId);

  orderEvents.emit(`user:${user.id}`, {
    type: 'order_status',
    order_id: orderId,
    status: 'CANCELLED',
    reason,
    timestamp: new Date().toISOString(),
  });

  return {
    ...trackOrder(db, user, orderId),
    cancellation_reason: reason,
  };
}
