import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { searchRestaurants, getRestaurantMenu } from '../services/catalogService.js';
import { viewCart, addToCart, CommerceError } from '../services/cartService.js';
import { previewOrder, placeOrder, trackOrder, cancelOrder } from '../services/orderService.js';

function okResult(data) {
  return {
    content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
    structuredContent: data,
  };
}

function errResult(err) {
  const payload =
    err instanceof CommerceError
      ? { error: err.message, code: err.code, details: err.details }
      : { error: err?.message || 'Unexpected error', code: 'INTERNAL_ERROR' };
  return {
    isError: true,
    content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
  };
}

/**
 * Creates a user-scoped McpServer instance exposing all 8 required Twiggy tools.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {object} user Authenticated user object from Bearer token
 */
export function createTwiggyMcpServer(db, user) {
  const server = new McpServer({
    name: 'twiggy-genie-mcp',
    version: '1.0.0',
  });

  // 1. search_restaurants
  server.tool(
    'search_restaurants',
    'Search open restaurants with cuisine, diet, price, rating, and delivery ETA filters.',
    {
      city: z.string().optional().describe('City name (defaults to user profile city; pass "all" for all cities)'),
      cuisine: z.string().optional().describe('Cuisine filter, e.g. South Indian, Biryani, Chinese'),
      query: z.string().optional().describe('Free-text query matching restaurant name, cuisine, or dish name'),
      veg_only: z.boolean().optional().describe('Restrict to restaurants with vegetarian dishes'),
      max_price: z.number().positive().optional().describe('Maximum dish price in INR'),
      min_rating: z.number().min(0).max(5).optional().describe('Minimum restaurant rating (0-5)'),
      max_eta: z.number().positive().optional().describe('Maximum delivery ETA in minutes'),
      limit: z.number().int().min(1).max(50).optional().describe('Max number of restaurants to return'),
    },
    async (args) => {
      try {
        const restaurants = searchRestaurants(db, user, args);
        return okResult({
          user_city: user.city,
          user_diet: user.diet,
          user_allergens: user.allergens,
          count: restaurants.length,
          restaurants,
        });
      } catch (err) {
        return errResult(err);
      }
    }
  );

  // 2. get_menu
  server.tool(
    'get_menu',
    'Retrieve a restaurant menu with structured diet, allergen, spice, price, and ETA fields.',
    {
      restaurant_id: z.string().min(1).describe('Restaurant ID, e.g. R001'),
      safe_only: z.boolean().optional().describe('If true, return only dishes compatible with user diet and allergens'),
      max_price: z.number().positive().optional().describe('Maximum dish price in INR'),
      min_spice: z.number().int().min(1).max(5).optional().describe('Minimum spice level (1-5)'),
      max_spice: z.number().int().min(1).max(5).optional().describe('Maximum spice level (1-5)'),
      query: z.string().optional().describe('Filter dishes by name substring'),
    },
    async ({ restaurant_id, ...filters }) => {
      try {
        const menu = getRestaurantMenu(db, user, restaurant_id, filters);
        if (!menu) {
          throw new CommerceError('RESTAURANT_NOT_FOUND', `Restaurant ${restaurant_id} not found.`, 404);
        }
        return okResult(menu);
      } catch (err) {
        return errResult(err);
      }
    }
  );

  // 3. add_to_cart
  server.tool(
    'add_to_cart',
    'Add a dish to the authenticated user cart. Enforces open restaurant, diet, and allergen rules in code.',
    {
      dish_id: z.string().min(1).describe('Dish ID, e.g. D0001'),
      quantity: z.number().int().min(1).max(50).default(1).describe('Quantity to add'),
      replace_cart: z.boolean().optional().describe('Clear existing cart if adding from a different restaurant'),
    },
    async (args) => {
      try {
        const cart = addToCart(db, user, args);
        return okResult(cart);
      } catch (err) {
        return errResult(err);
      }
    }
  );

  // 4. view_cart
  server.tool(
    'view_cart',
    'Retrieve the authenticated user current cart, totals, ETA, and budget flags.',
    {},
    async () => {
      try {
        const cart = viewCart(db, user);
        return okResult(cart);
      } catch (err) {
        return errResult(err);
      }
    }
  );

  // 5. preview_order
  server.tool(
    'preview_order',
    'Validate cart and generate a backend confirmation_id required before calling place_order.',
    {},
    async () => {
      try {
        const preview = previewOrder(db, user);
        return okResult(preview);
      } catch (err) {
        return errResult(err);
      }
    }
  );

  // 6. place_order
  server.tool(
    'place_order',
    'Place an order using a valid, unexpired confirmation_id from preview_order. Requires high_value_confirmed=true above ₹2,000.',
    {
      confirmation_id: z.string().min(1).describe('Confirmation ID returned by preview_order'),
      high_value_confirmed: z.boolean().optional().describe('Must be true when order total exceeds ₹2,000'),
    },
    async (args) => {
      try {
        const order = placeOrder(db, user, args);
        return okResult(order);
      } catch (err) {
        return errResult(err);
      }
    }
  );

  // 7. track_order
  server.tool(
    'track_order',
    'Track the current lifecycle status of an order belonging to the authenticated user.',
    {
      order_id: z.string().min(1).describe('Order ID, e.g. ORD_1234ABCD'),
    },
    async ({ order_id }) => {
      try {
        const order = trackOrder(db, user, order_id);
        return okResult(order);
      } catch (err) {
        return errResult(err);
      }
    }
  );

  // 8. cancel_order
  server.tool(
    'cancel_order',
    'Cancel an eligible order (PLACED or ACCEPTED) belonging to the authenticated user.',
    {
      order_id: z.string().min(1).describe('Order ID to cancel'),
      reason: z.string().max(250).optional().describe('Optional cancellation reason'),
    },
    async ({ order_id, reason }) => {
      try {
        const order = cancelOrder(db, user, order_id, reason);
        return okResult(order);
      } catch (err) {
        return errResult(err);
      }
    }
  );

  return server;
}
