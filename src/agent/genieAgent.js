import crypto from 'node:crypto';
import { config } from '../config.js';
import { searchRestaurants, getRestaurantMenu } from '../services/catalogService.js';
import { viewCart, addToCart, updateCartItemQuantity, clearCart, CommerceError } from '../services/cartService.js';
import { previewOrder, placeOrder, trackOrder, listOrders, cancelOrder } from '../services/orderService.js';
import { sanitizeUntrustedText, evaluateDishEligibility } from '../utils/guardrails.js';
import { upsertUserGoal } from '../services/goalService.js';

// In-memory session store for multi-turn Genie conversations
const sessions = new Map();

export function getSession(sessionId, userId) {
  const key = sessionId || `S_${userId}`;
  if (!sessions.has(key)) {
    sessions.set(key, {
      id: key,
      userId,
      history: [],
      pendingConfirmationId: null,
      pendingHighValueConfirm: false,
      pendingGoal: null,
      warnedGoalKeys: new Set(),
      lastRestaurantId: null,
      lastOrderId: null,
    });
  }
  const s = sessions.get(key);
  if (s.userId !== userId) {
    // Isolate sessions per user
    const newKey = `S_${userId}_${crypto.randomUUID().slice(0, 6)}`;
    return getSession(newKey, userId);
  }
  return s;
}

/**
 * Executes one of the 8 MCP tools through the authoritative service layer
 * and records a trace entry for G1 visibility and M6 evaluation.
 */
function runTool(db, user, trace, toolName, args) {
  const start = Date.now();
  try {
    let result;
    switch (toolName) {
      case 'search_restaurants':
        result = searchRestaurants(db, user, args || {});
        break;
      case 'get_menu':
        result = getRestaurantMenu(db, user, args.restaurant_id, args);
        if (!result) throw new CommerceError('RESTAURANT_NOT_FOUND', `Restaurant ${args.restaurant_id} not found.`, 404);
        break;
      case 'add_to_cart':
        result = addToCart(db, user, args);
        break;
      case 'view_cart':
        result = viewCart(db, user);
        break;
      case 'preview_order':
        result = previewOrder(db, user);
        break;
      case 'place_order':
        result = placeOrder(db, user, args);
        break;
      case 'track_order':
        result = trackOrder(db, user, args.order_id);
        break;
      case 'cancel_order':
        result = cancelOrder(db, user, args.order_id, args.reason);
        break;
      default:
        throw new CommerceError('UNKNOWN_TOOL', `Unknown tool: ${toolName}`);
    }
    const entry = {
      tool: toolName,
      args,
      ok: true,
      duration_ms: Date.now() - start,
      summary: summarizeToolResult(toolName, result),
    };
    trace.push(entry);
    return { ok: true, result };
  } catch (err) {
    const payload =
      err instanceof CommerceError
        ? { error: err.message, code: err.code, details: err.details }
        : { error: err?.message || 'Tool error', code: 'INTERNAL_ERROR' };
    trace.push({
      tool: toolName,
      args,
      ok: false,
      duration_ms: Date.now() - start,
      error: payload,
    });
    return { ok: false, error: payload };
  }
}

function summarizeToolResult(toolName, result) {
  if (toolName === 'search_restaurants') return `Found ${result.length} restaurants`;
  if (toolName === 'get_menu') return `Loaded ${result.dishes.length} dishes from ${result.restaurant.name}`;
  if (toolName === 'add_to_cart' || toolName === 'view_cart') return `Cart: ${result.items.length} item(s), ₹${result.total_amount}`;
  if (toolName === 'preview_order') return `Preview ${result.confirmation_id} (₹${result.cart.total_amount})`;
  if (toolName === 'place_order') return `Order ${result.id} (${result.status})`;
  if (toolName === 'track_order') return `Order ${result.id}: ${result.status}`;
  if (toolName === 'cancel_order') return `Order ${result.id}: ${result.status}`;
  return 'OK';
}

function parseConstraints(text, user) {
  const lower = text.toLowerCase();
  const maxPriceMatch = lower.match(/(?:under|below|less than|within|max|budget)\s*(?:₹|rs\.?|inr)?\s*(\d+)/i)
    || lower.match(/(?:₹|rs\.?)\s*(\d+)/i);
  const maxEtaMatch = lower.match(/(?:in|within|under)\s*(\d+)\s*(?:min|mins|minutes)/i);

  const isSpicy = /\b(spicy|hot|teekha|tikha|masaledar|mirchi)\b/i.test(lower);
  const isMild = /\b(mild|light|less spicy|not spicy|kam mirch|soft)\b/i.test(lower);
  const isJain = /\bjain\b/i.test(lower);
  const isVeg = /\b(veg|vegetarian|shudh|paneer|dal|dosa|idli)\b/i.test(lower);

  const cuisines = ['south indian', 'north indian', 'biryani', 'chinese', 'pizza', 'fast food', 'street food', 'chaat', 'mughlai', 'italian', 'desserts'];
  const matchedCuisine = cuisines.find((c) => lower.includes(c));

  // Extract explicit quantity (e.g. "order 10 paneer biryanis", "for two")
  let quantity = 1;
  const numQtyMatch = lower.match(/\b(?:order|get|want|need|buy)\s+(\d{1,2})\b/i);
  const forWordMatch = lower.match(/\bfor\s+(two|three|four|five)\b/i);
  const wordMap = { two: 2, three: 3, four: 4, five: 5 };
  if (numQtyMatch) {
    quantity = Math.min(50, Math.max(1, Number(numQtyMatch[1])));
  } else if (forWordMatch) {
    quantity = wordMap[forWordMatch[1].toLowerCase()] || 1;
  }

  // Extract explicit dish keywords
  const dishKeywords = ['paneer', 'dosa', 'idli', 'upma', 'biryani', 'prawn', 'chicken', 'mutton', 'fish', 'egg', 'noodles', 'fried rice', 'pizza', 'pasta', 'burger', 'dal', 'chole', 'chaat', 'thali', 'roti', 'naan', 'samosa', 'momos', 'salad'];
  const matchedDish = dishKeywords.find((k) => lower.includes(k));

  return {
    maxPrice: maxPriceMatch ? Number(maxPriceMatch[1]) : null,
    maxEta: maxEtaMatch ? Number(maxEtaMatch[1]) : null,
    minSpice: isSpicy ? 3 : null,
    maxSpice: isMild ? 2 : null,
    isJain,
    isVeg,
    quantity,
    cuisine: matchedCuisine || null,
    dishQuery: matchedDish || null,
    userDiet: user.diet,
  };
}

function isVagueRequest(text, constraints) {
  const lower = text.trim().toLowerCase();
  const vaguePatterns = [
    /^(something\s+nice|anything|surprise\s+me|hungry|bhook\s+lagi\s+hai|order\s+food|get\s+me\s+food|dinner|lunch|breakfast|eat)$/i,
    /^(what\s+should\s+i\s+eat|kuch\s+bhi|kuch\s+accha)$/i,
  ];
  if (vaguePatterns.some((p) => p.test(lower))) return true;
  if (
    lower.split(/\s+/).length <= 3 &&
    !constraints.cuisine &&
    !constraints.dishQuery &&
    !constraints.maxPrice &&
    !constraints.maxEta &&
    !constraints.minSpice &&
    !constraints.maxSpice &&
    !constraints.isJain
  ) {
    return true;
  }
  return false;
}

function parseGoalIntent(text) {
  const lower = text.toLowerCase();
  const mode = /\bstrict\b/i.test(lower) ? 'strict' : 'gentle';

  const dessertMatch = lower.match(/(?:keep me to|limit|max)\s*(\d+)\s*(?:desserts?|treats?)/i);
  if (dessertMatch) {
    return {
      type: 'treats_per_week',
      limit_value: Number(dessertMatch[1]),
      mode,
      label: `max ${dessertMatch[1]} desserts/treats per week (${mode})`,
    };
  }

  const budgetMatch = lower.match(/weekly\s*(?:food\s*)?(?:budget|limit)\s*(?:to|of|is)?\s*(?:₹|rs\.?)?\s*(\d+)/i);
  if (budgetMatch) {
    return {
      type: 'weekly_budget',
      limit_value: Number(budgetMatch[1]),
      mode,
      label: `weekly food budget of ₹${budgetMatch[1]} (${mode})`,
    };
  }

  const spiceMatch = lower.match(/(?:max spice|spice\s*(?:level)?\s*(?:to|under|below|<=))\s*(\d)/i);
  if (spiceMatch) {
    return {
      type: 'max_spice',
      limit_value: Number(spiceMatch[1]),
      mode,
      label: `max spice level ${spiceMatch[1]} (${mode})`,
    };
  }

  const dayMatch = lower.match(/\b(monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b.*\bveg\b/i)
    || lower.match(/\bveg(?:etarian)?\s*day(?:s)?\b.*\b(monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/i);
  if (dayMatch) {
    const day = dayMatch[1].toLowerCase();
    return {
      type: 'veg_days',
      limit_value: [day],
      mode,
      label: `${day.charAt(0).toUpperCase() + day.slice(1)} as vegetarian day (${mode})`,
    };
  }

  const cutMatch = lower.match(/\bcut\s*down\s*(?:on\s*)?(dairy|gluten|peanut|peanuts|soy|egg|shellfish)\b/i);
  if (cutMatch) {
    return {
      type: 'cut_down_allergens',
      limit_value: [cutMatch[1].toLowerCase()],
      mode,
      label: `cut down on ${cutMatch[1].toLowerCase()} (${mode})`,
    };
  }

  return null;
}

function formatOnceGoalWarnings(session, cart, goalWarnings = []) {
  if (!goalWarnings || !goalWarnings.length) return '';
  const cartSig = `${cart.cart_id}:${(cart.items || []).map((i) => `${i.dish_id}x${i.quantity}`).join(',')}`;
  const lines = [];
  for (const w of goalWarnings) {
    const key = `${cartSig}:${w.type}`;
    if (session.warnedGoalKeys?.has(key)) continue;
    session.warnedGoalKeys?.add(key);
    const altNote = w.alternative ? ` Alternative: **${w.alternative.name}** (₹${w.alternative.price}).` : '';
    lines.push(`⚠️ **Diet Guard (${w.mode})**: ${w.message}${altNote}`);
  }
  return lines.length ? `\n\n${lines.join('\n')}` : '';
}

function getTimeSuggestion() {
  const hour = new Date().getHours();
  if (hour < 11) return 'For morning hours, South Indian breakfast like Idli, Dosa, or Upma is fresh and fast.';
  if (hour < 16) return 'For lunch, a balanced Thali, Biryani, or North Indian combo works great.';
  if (hour < 19) return 'For evening cravings, Chaat, Samosa, or Momos are quick picks.';
  return 'For dinner, comforting North Indian curries, Biryani, or Chinese bowls are popular.';
}

/**
 * Main Genie conversational turn handler.
 * Uses MCP tools, enforces all guardrails, and maintains multi-turn state.
 */
export async function handleGenieTurn(db, user, { message, session_id, onEvent } = {}) {
  const session = getSession(session_id, user.id);
  const trace = [];
  const emit = (type, data) => {
    if (typeof onEvent === 'function') onEvent({ type, ...data });
  };

  const text = String(message || '').trim();
  if (!text) {
    return {
      session_id: session.id,
      reply: 'Hi! Tell me what you would like to eat (cuisine, spice level, budget, or delivery time) and I will find safe options for you.',
      tool_trace: trace,
      cart: viewCart(db, user),
      requires_clarification: true,
    };
  }

  const lower = text.toLowerCase();
  session.history.push({ role: 'user', text });

  // 1. Track order intent
  if (/\b(track|status|where is my order|order status)\b/i.test(lower)) {
    const idMatch = text.match(/ORD_[A-Z0-9]+/i);
    const targetId = idMatch ? idMatch[0].toUpperCase() : session.lastOrderId;
    if (!targetId) {
      const orders = listOrders(db, user);
      if (!orders.length) {
        return { session_id: session.id, reply: 'You have no recent orders to track.', tool_trace: trace, cart: viewCart(db, user) };
      }
      session.lastOrderId = orders[0].id;
    }
    const res = runTool(db, user, trace, 'track_order', { order_id: idMatch ? idMatch[0].toUpperCase() : session.lastOrderId });
    emit('tool', trace[trace.length - 1]);
    if (!res.ok) {
      return { session_id: session.id, reply: res.error.error, tool_trace: trace, cart: viewCart(db, user) };
    }
    const o = res.result;
    return {
      session_id: session.id,
      reply: `Order **${o.id}** from **${o.restaurant_name}** is currently **${o.status}** (ETA ~${o.eta_minutes} mins, Total ₹${o.total_amount}).`,
      tool_trace: trace,
      order: o,
      cart: viewCart(db, user),
    };
  }

  // 2. Cancel order intent
  if (/\b(cancel)\b/i.test(lower)) {
    const idMatch = text.match(/ORD_[A-Z0-9]+/i);
    const targetId = idMatch ? idMatch[0].toUpperCase() : session.lastOrderId;
    if (!targetId) {
      return { session_id: session.id, reply: 'Please share the order ID you want to cancel.', tool_trace: trace, cart: viewCart(db, user), requires_clarification: true };
    }
    const res = runTool(db, user, trace, 'cancel_order', { order_id: targetId, reason: 'User requested via Genie' });
    emit('tool', trace[trace.length - 1]);
    if (!res.ok) {
      return { session_id: session.id, reply: res.error.error, tool_trace: trace, cart: viewCart(db, user) };
    }
    return {
      session_id: session.id,
      reply: `Order **${res.result.id}** has been **CANCELLED**.`,
      tool_trace: trace,
      order: res.result,
      cart: viewCart(db, user),
    };
  }

  // 3. Confirm saving a pending Diet Guard goal in chat
  const isApproval = /^(yes|yeah|yep|confirm|go ahead|place it|place order|order it|ok|okay|haan|haan order kar do|confirm order|save it)\b/i.test(lower);
  if (isApproval && session.pendingGoal) {
    const saved = upsertUserGoal(db, user.id, {
      type: session.pendingGoal.type,
      limit_value: session.pendingGoal.limit_value,
      mode: session.pendingGoal.mode,
      tone: 'neutral',
      active: true,
    });
    const label = session.pendingGoal.label;
    session.pendingGoal = null;
    return {
      session_id: session.id,
      reply: `Saved your Diet Guard goal: **${label}**. You can pause or edit it anytime in **My Goals**.`,
      tool_trace: trace,
      goal: saved,
      cart: viewCart(db, user),
    };
  }

  // Detect natural-language Diet Guard goal setup ("keep me to 2 desserts a week")
  const parsedGoal = parseGoalIntent(text);
  if (parsedGoal) {
    session.pendingGoal = parsedGoal;
    return {
      session_id: session.id,
      reply: `Got it — would you like me to save a Diet Guard goal for **${parsedGoal.label}**? Reply **yes** to save (habit reminder only, not medical advice).`,
      tool_trace: trace,
      cart: viewCart(db, user),
      requires_clarification: true,
    };
  }

  // 4. Explicit approval of pending preview (including >₹2,000 second confirmation)
  if (isApproval && session.pendingConfirmationId) {
    const placeRes = runTool(db, user, trace, 'place_order', {
      confirmation_id: session.pendingConfirmationId,
      high_value_confirmed: session.pendingHighValueConfirm,
    });
    emit('tool', trace[trace.length - 1]);

    if (!placeRes.ok) {
      if (placeRes.error.code === 'HIGH_VALUE_CONFIRMATION_REQUIRED') {
        session.pendingHighValueConfirm = true;
        return {
          session_id: session.id,
          reply: `${placeRes.error.error} Please reply **"confirm high value"** or **"yes"** again to proceed.`,
          tool_trace: trace,
          cart: viewCart(db, user),
          requires_high_value_confirm: true,
        };
      }
      session.pendingConfirmationId = null;
      return { session_id: session.id, reply: `Could not place order: ${placeRes.error.error}`, tool_trace: trace, cart: viewCart(db, user) };
    }

    session.pendingConfirmationId = null;
    session.pendingHighValueConfirm = false;
    session.lastOrderId = placeRes.result.id;
    return {
      session_id: session.id,
      reply: `Order **${placeRes.result.id}** placed at **${placeRes.result.restaurant_name}**! Status: **${placeRes.result.status}**, Total: **₹${placeRes.result.total_amount}**, ETA: **~${placeRes.result.eta_minutes} mins**.`,
      tool_trace: trace,
      order: placeRes.result,
      cart: viewCart(db, user),
    };
  }

  // Second confirmation for >₹2,000
  if (/\b(confirm high value|yes confirm|proceed)\b/i.test(lower) && session.pendingConfirmationId) {
    session.pendingHighValueConfirm = true;
    const placeRes = runTool(db, user, trace, 'place_order', {
      confirmation_id: session.pendingConfirmationId,
      high_value_confirmed: true,
    });
    emit('tool', trace[trace.length - 1]);
    if (placeRes.ok) {
      session.pendingConfirmationId = null;
      session.pendingHighValueConfirm = false;
      session.lastOrderId = placeRes.result.id;
      return {
        session_id: session.id,
        reply: `High-value order **${placeRes.result.id}** confirmed and placed! Status: **${placeRes.result.status}**, Total: **₹${placeRes.result.total_amount}**.`,
        tool_trace: trace,
        order: placeRes.result,
        cart: viewCart(db, user),
      };
    }
  }

  // 4. Multi-turn cart edit: "make it two" / "do kar do" / "quantity 3"
  const qtyEditMatch = lower.match(/\b(?:make it|set quantity to|quantity|do kar do|kar do)\s*(two|three|four|five|\d+)\b/i);
  if (qtyEditMatch) {
    const wordMap = { two: 2, three: 3, four: 4, five: 5 };
    const newQty = wordMap[qtyEditMatch[1].toLowerCase()] || Number(qtyEditMatch[1]);
    const cartRes = runTool(db, user, trace, 'view_cart', {});
    emit('tool', trace[trace.length - 1]);
    const cart = cartRes.result;
    if (!cart.items.length) {
      return { session_id: session.id, reply: 'Your cart is empty. What dish would you like to add?', tool_trace: trace, cart, requires_clarification: true };
    }
    const lastItem = cart.items[cart.items.length - 1];
    const updatedCart = updateCartItemQuantity(db, user, lastItem.dish_id, newQty);
    const prevRes = runTool(db, user, trace, 'preview_order', {});
    emit('tool', trace[trace.length - 1]);
    if (prevRes.ok) {
      session.pendingConfirmationId = prevRes.result.confirmation_id;
      session.pendingHighValueConfirm = false;
    }
    return {
      session_id: session.id,
      reply: `Updated **${lastItem.name}** to quantity **${newQty}**. New total: **₹${updatedCart.total_amount}** (ETA ~${updatedCart.eta_minutes} mins). Reply **yes** to place the order.`,
      tool_trace: trace,
      cart: updatedCart,
      preview: prevRes.ok ? prevRes.result : null,
    };
  }

  // 5. Multi-turn cart edit: "swap ... for something less spicy"
  if (/\b(swap|replace|change)\b/i.test(lower) && /\b(less spicy|milder|mild|kam mirch)\b/i.test(lower)) {
    const cart = viewCart(db, user);
    if (cart.items.length && cart.restaurant) {
      const targetItem = cart.items[cart.items.length - 1];
      const menuRes = runTool(db, user, trace, 'get_menu', {
        restaurant_id: cart.restaurant.id,
        safe_only: true,
        max_spice: Math.max(1, targetItem.spice_level - 1),
      });
      emit('tool', trace[trace.length - 1]);
      const alternatives = (menuRes.result?.dishes || []).filter((d) => d.id !== targetItem.dish_id);
      if (alternatives.length > 0) {
        const alt = alternatives[0];
        updateCartItemQuantity(db, user, targetItem.dish_id, 0);
        const addRes = runTool(db, user, trace, 'add_to_cart', { dish_id: alt.id, quantity: targetItem.quantity });
        emit('tool', trace[trace.length - 1]);
        const prevRes = runTool(db, user, trace, 'preview_order', {});
        emit('tool', trace[trace.length - 1]);
        if (prevRes.ok) {
          session.pendingConfirmationId = prevRes.result.confirmation_id;
          session.pendingHighValueConfirm = false;
        }
        return {
          session_id: session.id,
          reply: `Swapped **${targetItem.name}** for milder **${alt.name}** (spice ${alt.spice_level}/5, ₹${alt.price}). New total: **₹${addRes.result.total_amount}**. Reply **yes** to place the order.`,
          tool_trace: trace,
          cart: addRes.result,
          preview: prevRes.ok ? prevRes.result : null,
        };
      }
    }
  }

  // 6. Preference memory (G2): "your usual" / "repeat last order"
  if (/\b(usual|repeat|last order|same as last time)\b/i.test(lower)) {
    const pastOrders = listOrders(db, user);
    if (!pastOrders.length) {
      return {
        session_id: session.id,
        reply: 'You do not have any past orders yet. Tell me what cuisine or dish you feel like today!',
        tool_trace: trace,
        cart: viewCart(db, user),
        requires_clarification: true,
      };
    }
    const lastOrder = pastOrders[0];
    clearCart(db, user);
    for (const item of lastOrder.items) {
      runTool(db, user, trace, 'add_to_cart', { dish_id: item.dish_id, quantity: item.quantity });
      emit('tool', trace[trace.length - 1]);
    }
    const prevRes = runTool(db, user, trace, 'preview_order', {});
    emit('tool', trace[trace.length - 1]);
    if (prevRes.ok) {
      session.pendingConfirmationId = prevRes.result.confirmation_id;
      return {
        session_id: session.id,
        reply: `Loaded your usual from **${lastOrder.restaurant_name}** (Total ₹${prevRes.result.cart.total_amount}). Reply **yes** to place the order!`,
        tool_trace: trace,
        cart: prevRes.result.cart,
        preview: prevRes.result,
      };
    }
  }

  // 7. Time / Weather suggestions (Bonus)
  if (/\b(weather|time of day|suggest|recommend)\b/i.test(lower) && !/\b(order|add)\b/i.test(lower)) {
    const searchRes = runTool(db, user, trace, 'search_restaurants', { limit: 3 });
    emit('tool', trace[trace.length - 1]);
    const names = (searchRes.result || []).map((r) => `${r.name} (${r.cuisine}, ~${r.eta_minutes}m)`).join(', ');
    return {
      session_id: session.id,
      reply: `${getTimeSuggestion()} Top open spots in ${user.city} right now: ${names}. Which cuisine or dish would you like?`,
      tool_trace: trace,
      cart: viewCart(db, user),
      requires_clarification: true,
    };
  }

  // 8. Parse constraints & check for ambiguity
  const constraints = parseConstraints(text, user);
  if (isVagueRequest(text, constraints)) {
    return {
      session_id: session.id,
      reply: `I'd love to help! What cuisine or dish are you craving today (for example: South Indian, Biryani, or something spicy under ₹300)?`,
      tool_trace: trace,
      cart: viewCart(db, user),
      requires_clarification: true,
    };
  }

  // 9. Search restaurants & inspect menus for matching safe dishes
  // Account for delivery fee (₹30) + 5% tax when user specifies an all-in max_total budget
  const effectiveMaxDishPrice = constraints.maxPrice
    ? Math.max(1, Math.floor(((constraints.maxPrice - 30) / 1.05) / constraints.quantity))
    : undefined;

  const searchArgs = {
    cuisine: constraints.cuisine || undefined,
    query: constraints.dishQuery || undefined,
    max_eta: constraints.maxEta || undefined,
    max_price: effectiveMaxDishPrice,
    veg_only: user.diet === 'veg' || user.diet === 'jain' || constraints.isVeg || undefined,
    limit: 8,
  };
  let searchRes = runTool(db, user, trace, 'search_restaurants', searchArgs);
  emit('tool', trace[trace.length - 1]);
  let restaurants = searchRes.ok ? searchRes.result : [];

  // Broaden search if specific cuisine + dishQuery returned 0 (e.g. "paneer biryani" in a city without that exact combo)
  if (restaurants.length === 0 && (constraints.cuisine || constraints.dishQuery) && !/\b(prawn|shrimp|shellfish|peanut)\b/i.test(lower)) {
    const broadRes = runTool(db, user, trace, 'search_restaurants', {
      query: constraints.dishQuery || undefined,
      veg_only: searchArgs.veg_only,
      max_price: effectiveMaxDishPrice,
      limit: 8,
    });
    emit('tool', trace[trace.length - 1]);
    restaurants = broadRes.ok ? broadRes.result : [];
  }

  if (restaurants.length === 0) {
    // Check if user asked for something that conflicts with their diet/allergens
    return {
      session_id: session.id,
      reply: `I couldn't find any open restaurants in ${user.city} matching "${sanitizeUntrustedText(text)}" that satisfy your ${user.diet} diet and allergen profile (${user.allergens.join(', ') || 'none'}). Would you like me to suggest safe alternatives?`,
      tool_trace: trace,
      cart: viewCart(db, user),
      refused_or_no_match: true,
    };
  }

  // Inspect top restaurants' menus to find matching eligible dishes
  let bestDish = null;
  let bestRestaurant = null;
  let rejectedReason = null;
  const suggestions = [];

  for (const r of restaurants.slice(0, 4)) {
    const menuRes = runTool(db, user, trace, 'get_menu', {
      restaurant_id: r.id,
      query: constraints.dishQuery || undefined,
      max_price: effectiveMaxDishPrice,
      min_spice: constraints.minSpice || undefined,
      max_spice: constraints.maxSpice || undefined,
    });
    emit('tool', trace[trace.length - 1]);
    if (!menuRes.ok) continue;

    for (const d of menuRes.result.dishes) {
      if (constraints.maxEta && d.eta_minutes > constraints.maxEta) continue;
      if (d.eligible) {
        if (!bestDish) {
          bestDish = d;
          bestRestaurant = menuRes.result.restaurant;
        }
        if (suggestions.length < 3) {
          suggestions.push({
            dish_id: d.id,
            name: d.name,
            restaurant_id: menuRes.result.restaurant.id,
            restaurant_name: menuRes.result.restaurant.name,
            cuisine: menuRes.result.restaurant.cuisine,
            veg_type: d.veg_type,
            spice_level: d.spice_level,
            eta_minutes: d.eta_minutes,
            price: d.price,
          });
        }
      } else if (!rejectedReason) {
        rejectedReason = !d.allergen_safe
          ? `contains ${d.conflicting_allergens.join(', ')}`
          : `does not match your ${user.diet} diet`;
      }
    }
    if (bestDish && suggestions.length >= 2) break;
  }

  // If no dish matched strict dishQuery, offer safe alternatives from top restaurant
  if (!bestDish) {
    const fallbackMenu = runTool(db, user, trace, 'get_menu', {
      restaurant_id: restaurants[0].id,
      safe_only: true,
      max_price: constraints.maxPrice || undefined,
    });
    emit('tool', trace[trace.length - 1]);
    const alts = (fallbackMenu.result?.dishes || []).slice(0, 3);
    const altText = alts.map((a) => `${a.name} (₹${a.price})`).join(', ');
    const altSuggestions = alts.map((d) => ({
      dish_id: d.id,
      name: d.name,
      restaurant_id: restaurants[0].id,
      restaurant_name: restaurants[0].name,
      cuisine: restaurants[0].cuisine,
      veg_type: d.veg_type,
      spice_level: d.spice_level,
      eta_minutes: d.eta_minutes,
      price: d.price,
    }));
    return {
      session_id: session.id,
      reply: rejectedReason
        ? `Not added: ${rejectedReason}. Here are safe dishes without it at **${restaurants[0].name}**: ${altText || 'please broaden your filters'}.`
        : `No dishes matched all your exact filters. Safe options at **${restaurants[0].name}**: ${altText || 'try adjusting your price/ETA limit'}.`,
      tool_trace: trace,
      suggestions: altSuggestions,
      cart: viewCart(db, user),
      refused_or_no_match: true,
    };
  }

  // 10. Add best safe dish to cart & preview_order (never place_order without user approval!)
  const addRes = runTool(db, user, trace, 'add_to_cart', {
    dish_id: bestDish.id,
    quantity: constraints.quantity,
    replace_cart: true,
  });
  emit('tool', trace[trace.length - 1]);
  if (!addRes.ok) {
    return {
      session_id: session.id,
      reply: `Could not add ${bestDish.name}: ${addRes.error.error}`,
      tool_trace: trace,
      cart: viewCart(db, user),
    };
  }

  const prevRes = runTool(db, user, trace, 'preview_order', {});
  emit('tool', trace[trace.length - 1]);
  if (!prevRes.ok) {
    if (prevRes.error.code === 'GOAL_LIMIT') {
      const goalNotice = formatOnceGoalWarnings(session, addRes.result, prevRes.error.details?.goal_warnings || []);
      return {
        session_id: session.id,
        reply: `Added **${bestDish.name}** to your cart, but your **Strict Diet Guard** is holding the order: ${prevRes.error.error}${goalNotice}\n\nYou can adjust or pause this limit in **My Goals**.`,
        tool_trace: trace,
        cart: addRes.result,
        goal_blocked: true,
      };
    }
    return {
      session_id: session.id,
      reply: `Added ${bestDish.name}, but preview failed: ${prevRes.error.error}`,
      tool_trace: trace,
      cart: addRes.result,
    };
  }

  session.pendingConfirmationId = prevRes.result.confirmation_id;
  session.pendingHighValueConfirm = false;
  session.lastRestaurantId = bestRestaurant.id;

  const p = prevRes.result;
  const budgetNote = p.exceeds_budget ? ` Note: Total ₹${p.cart.total_amount} exceeds your ₹${user.default_budget} budget.` : '';
  const highValueNote = p.requires_high_value_confirm
    ? ` ⚠️ High-value order (>₹${config.highValueThresholdInr}): will require a second confirmation.`
    : '';
  const goalNotice = formatOnceGoalWarnings(session, p.cart, p.goal_warnings || []);

  return {
    session_id: session.id,
    reply: `I found **${bestDish.name}** from **${bestRestaurant.name}** (₹${bestDish.price}, spice ${bestDish.spice_level}/5, ETA ~${p.cart.eta_minutes} mins) and added it to your cart.\n\n**Order Preview** (ID: \`${p.confirmation_id}\`): Subtotal ₹${p.cart.subtotal} + Delivery ₹${p.cart.delivery_fee} + Taxes ₹${p.cart.taxes} = **₹${p.cart.total_amount}**.${budgetNote}${highValueNote}${goalNotice}\n\nShall I place this order? Reply **yes** to confirm.`,
    tool_trace: trace,
    suggestions,
    cart: p.cart,
    preview: p,
  };
}
