import crypto from 'node:crypto';
import { config } from '../config.js';
import { getCityCoords } from '../utils/auth.js';
import { estimateTravelMinutes } from '../utils/eta.js';
import { evaluateDishEligibility } from '../utils/guardrails.js';
import { checkGoals } from './goalService.js';

export class CommerceError extends Error {
  constructor(code, message, status = 400, details = {}) {
    super(message);
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

export function getOrCreateCart(db, userId) {
  let cart = db.prepare('SELECT * FROM carts WHERE user_id = ?').get(userId);
  if (!cart) {
    const id = `CART_${crypto.randomUUID()}`;
    db.prepare('INSERT INTO carts (id, user_id) VALUES (?, ?)').run(id, userId);
    cart = db.prepare('SELECT * FROM carts WHERE id = ?').get(id);
  }
  return cart;
}

export function invalidateCartConfirmations(db, cartId) {
  db.prepare(`
    UPDATE confirmations
    SET invalidated_at = datetime('now')
    WHERE cart_id = ? AND used_at IS NULL AND invalidated_at IS NULL
  `).run(cartId);
}

export function viewCart(db, user, { includeGoals = true } = {}) {
  const cart = getOrCreateCart(db, user.id);
  const rows = db.prepare(`
    SELECT ci.id AS cart_item_id, ci.quantity, ci.unit_price,
           d.id AS dish_id, d.name AS dish_name, d.veg_type, d.jain_friendly,
           d.spice_level, d.allergens_json, d.prep_minutes, d.restaurant_id
    FROM cart_items ci
    JOIN dishes d ON d.id = ci.dish_id
    WHERE ci.cart_id = ?
    ORDER BY ci.added_at ASC
  `).all(cart.id);

  if (rows.length === 0) {
    return {
      cart_id: cart.id,
      user_id: user.id,
      restaurant: null,
      items: [],
      subtotal: 0,
      delivery_fee: 0,
      taxes: 0,
      total_amount: 0,
      eta_minutes: 0,
      exceeds_budget: false,
      requires_high_value_confirm: false,
    };
  }

  const restaurant = db.prepare('SELECT * FROM restaurants WHERE id = ?').get(cart.restaurant_id);
  const userCoords =
    user.lat != null && user.lng != null ? { lat: user.lat, lng: user.lng } : getCityCoords(user.city);
  const travelMinutes = restaurant
    ? estimateTravelMinutes(userCoords.lat, userCoords.lng, restaurant.lat, restaurant.lng)
    : 12;

  let subtotal = 0;
  let maxPrep = 0;
  const items = rows.map((row) => {
    const lineTotal = Math.round(row.unit_price * row.quantity * 100) / 100;
    subtotal += lineTotal;
    if (row.prep_minutes > maxPrep) maxPrep = row.prep_minutes;
    return {
      dish_id: row.dish_id,
      name: row.dish_name,
      veg_type: row.veg_type,
      jain_friendly: Boolean(row.jain_friendly),
      spice_level: row.spice_level,
      allergens: JSON.parse(row.allergens_json || '[]'),
      quantity: row.quantity,
      unit_price: row.unit_price,
      line_total: lineTotal,
      prep_minutes: row.prep_minutes,
    };
  });

  subtotal = Math.round(subtotal * 100) / 100;
  const deliveryFee = 30;
  const taxes = Math.round(subtotal * 0.05 * 100) / 100;
  const totalAmount = Math.round((subtotal + deliveryFee + taxes) * 100) / 100;

  const cartResult = {
    cart_id: cart.id,
    user_id: user.id,
    restaurant: restaurant
      ? {
          id: restaurant.id,
          name: restaurant.name,
          city: restaurant.city,
          is_open: Boolean(restaurant.is_open),
        }
      : null,
    items,
    subtotal,
    delivery_fee: deliveryFee,
    taxes,
    total_amount: totalAmount,
    eta_minutes: maxPrep + travelMinutes,
    exceeds_budget: user.default_budget != null ? totalAmount > Number(user.default_budget) : false,
    requires_high_value_confirm: totalAmount > config.highValueThresholdInr,
  };

  if (includeGoals) {
    cartResult.goal_warnings = checkGoals(db, user, cartResult);
  }
  return cartResult;
}

export function addToCart(db, user, { dish_id, quantity = 1, replace_cart = false }) {
  const qty = Number(quantity);
  if (!Number.isInteger(qty) || qty < 1 || qty > 50) {
    throw new CommerceError('INVALID_QUANTITY', 'Quantity must be an integer between 1 and 50.');
  }

  const dish = db.prepare('SELECT * FROM dishes WHERE id = ?').get(dish_id);
  if (!dish) {
    throw new CommerceError('DISH_NOT_FOUND', `Dish ${dish_id} not found.`, 404);
  }

  const restaurant = db.prepare('SELECT * FROM restaurants WHERE id = ?').get(dish.restaurant_id);
  if (!restaurant || !restaurant.is_open) {
    throw new CommerceError(
      'RESTAURANT_CLOSED',
      `Restaurant ${restaurant ? restaurant.name : dish.restaurant_id} is currently closed and not accepting orders.`,
      400,
      { restaurant_id: dish.restaurant_id }
    );
  }

  // Code-enforced dietary and allergen guardrails
  const eligibility = evaluateDishEligibility(dish, user);
  if (!eligibility.diet_compatible) {
    throw new CommerceError(
      'DIET_VIOLATION',
      `Dish "${dish.name}" (${dish.veg_type}${dish.jain_friendly ? ', jain' : ''}) violates your "${user.diet}" dietary profile.`,
      400,
      { dish_id: dish.id, veg_type: dish.veg_type, user_diet: user.diet }
    );
  }
  if (!eligibility.allergen_safe) {
    throw new CommerceError(
      'ALLERGEN_VIOLATION',
      `Dish "${dish.name}" contains conflicting allergen(s): ${eligibility.conflicting_allergens.join(', ')}.`,
      400,
      { dish_id: dish.id, conflicting_allergens: eligibility.conflicting_allergens }
    );
  }

  const cart = getOrCreateCart(db, user.id);
  const existingCount = db.prepare('SELECT COUNT(*) AS cnt FROM cart_items WHERE cart_id = ?').get(cart.id).cnt;

  if (existingCount > 0 && cart.restaurant_id && cart.restaurant_id !== dish.restaurant_id) {
    if (!replace_cart) {
      throw new CommerceError(
        'DIFFERENT_RESTAURANT',
        `Your cart currently has items from restaurant ${cart.restaurant_id}. Clear the cart or set replace_cart=true to order from ${restaurant.name}.`,
        409,
        { current_restaurant_id: cart.restaurant_id, requested_restaurant_id: dish.restaurant_id }
      );
    }
    db.prepare('DELETE FROM cart_items WHERE cart_id = ?').run(cart.id);
  }

  db.prepare(`UPDATE carts SET restaurant_id = ?, updated_at = datetime('now') WHERE id = ?`).run(
    dish.restaurant_id,
    cart.id
  );

  const existingItem = db
    .prepare('SELECT * FROM cart_items WHERE cart_id = ? AND dish_id = ?')
    .get(cart.id, dish.id);

  if (existingItem) {
    db.prepare('UPDATE cart_items SET quantity = quantity + ?, unit_price = ? WHERE id = ?').run(
      qty,
      dish.price,
      existingItem.id
    );
  } else {
    db.prepare(
      'INSERT INTO cart_items (id, cart_id, dish_id, quantity, unit_price) VALUES (?, ?, ?, ?, ?)'
    ).run(`CI_${crypto.randomUUID()}`, cart.id, dish.id, qty, dish.price);
  }

  invalidateCartConfirmations(db, cart.id);
  return viewCart(db, user);
}

export function updateCartItemQuantity(db, user, dishId, quantity) {
  const qty = Number(quantity);
  if (!Number.isInteger(qty) || qty > 50) {
    throw new CommerceError('INVALID_QUANTITY', 'Quantity must be an integer <= 50.');
  }

  const cart = getOrCreateCart(db, user.id);
  const existingItem = db
    .prepare('SELECT * FROM cart_items WHERE cart_id = ? AND dish_id = ?')
    .get(cart.id, dishId);

  if (!existingItem) {
    throw new CommerceError('CART_ITEM_NOT_FOUND', `Dish ${dishId} is not in your cart.`, 404);
  }

  if (qty <= 0) {
    db.prepare('DELETE FROM cart_items WHERE id = ?').run(existingItem.id);
    const remaining = db.prepare('SELECT COUNT(*) AS cnt FROM cart_items WHERE cart_id = ?').get(cart.id).cnt;
    if (remaining === 0) {
      db.prepare(`UPDATE carts SET restaurant_id = NULL, updated_at = datetime('now') WHERE id = ?`).run(cart.id);
    }
  } else {
    db.prepare('UPDATE cart_items SET quantity = ? WHERE id = ?').run(qty, existingItem.id);
    db.prepare(`UPDATE carts SET updated_at = datetime('now') WHERE id = ?`).run(cart.id);
  }

  invalidateCartConfirmations(db, cart.id);
  return viewCart(db, user);
}

export function clearCart(db, user) {
  const cart = getOrCreateCart(db, user.id);
  db.prepare('DELETE FROM cart_items WHERE cart_id = ?').run(cart.id);
  db.prepare(`UPDATE carts SET restaurant_id = NULL, updated_at = datetime('now') WHERE id = ?`).run(cart.id);
  invalidateCartConfirmations(db, cart.id);
  return viewCart(db, user);
}
