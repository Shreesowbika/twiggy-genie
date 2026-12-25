# Completed Stages

## Stage 1: Project Setup, Repo Structure & Database Schema
- Created `package.json` with `@modelcontextprotocol/sdk`, `express`, `zod`, and `dotenv` (using Node 24 built-in `node:sqlite`).
- Created `.gitignore` and `.env.example`.
- Created `src/config.js` for centralized environment configuration.
- Created `src/db/schema.js` and `src/db/connection.js` defining all core tables (`users`, `restaurants`, `dishes`, `carts`, `cart_items`, `confirmations`, `orders`, `order_items`, `group_carts`) and indexes.
- Installed npm dependencies and verified SQLite schema initialization.

## Stage 2: Dataset Seeding & Normalization
- Created `src/utils/normalize.js` for canonical allergen aliasing (e.g. `peanuts` → `peanut`, `nuts` → `peanut` + `tree_nut`) and diet normalization (`veg`, `jain`, `eggetarian`, `nonveg`).
- Created `src/db/seed.js` and `scripts/seed.js` (`npm run seed`) to idempotently seed all 120 restaurants (`R001`–`R120`, 111 open / 9 closed) and 3,000 dishes (`D0001`–`D3000`).
- Added `tests/seed.test.js` and verified all tests pass.

## Stage 3: Authentication, User Profiles & Eval Token Endpoint (M1)
- Created `src/utils/auth.js` with `scrypt` password hashing, HMAC-SHA256 JWT signing/verification, and city coordinate defaults.
- Created `src/middleware/auth.js` (`requireAuth` / `authenticateRequest`) to enforce bearer token authentication and DB-backed user identity.
- Created `src/routes/auth.js` implementing `POST /api/auth/signup`, `POST /api/auth/login`, `GET /api/profile`, `PUT /api/profile`, and the exact `POST /api/eval/token` contract.
- Created `src/app.js` and `src/server.js`.
- Added `tests/auth.test.js` and verified all 6 tests pass (`npm test`).

## Stage 4: Commerce API — Restaurant Search, ETA & Menus (M2)
- Created `src/utils/eta.js` for Haversine distance and delivery ETA (`prep_minutes + distance-based travel_minutes`).
- Created `src/utils/guardrails.js` with code-enforced diet compatibility (`veg`, `jain`, `eggetarian`, `nonveg`), allergen conflict detection, and untrusted-text sanitization.
- Created `src/services/catalogService.js` (`searchRestaurants`, `getRestaurantMenu`) and `src/routes/restaurants.js` (`GET /api/restaurants`, `GET /api/restaurants/:id/menu`).
- Wired restaurant routes into `src/app.js` and added `tests/restaurants.test.js` (9/9 tests passing).

## Stage 5: Commerce API — Cart, Guardrails & Closed-Restaurant Enforcement (M2, M5)
- Created `src/services/cartService.js` with per-user cart isolation, single-restaurant enforcement, `delivery_fee`, `taxes`, `eta_minutes`, `exceeds_budget`, and `requires_high_value_confirm` (>₹2,000) flags.
- Enforced closed-restaurant rejection (`RESTAURANT_CLOSED`), dietary compatibility (`DIET_VIOLATION`), and allergen conflict blocking (`ALLERGEN_VIOLATION`) directly in code, plus automatic confirmation invalidation on cart mutation.
- Created `src/routes/cart.js` (`GET /api/cart`, `POST /api/cart/items`, `PATCH /api/cart/items/:dishId`, `DELETE /api/cart/items/:dishId`, `DELETE /api/cart`) and wired into `src/app.js`.
- Added `tests/cart.test.js` and verified all 13 tests pass (`npm test`).

## Stage 6: Order Preview, Confirmation-ID Security, Order Lifecycle & Simulator (M2, M5)
- Created `src/services/orderSimulator.js` advancing orders through `PLACED` → `ACCEPTED` → `PREPARING` → `OUT_FOR_DELIVERY` → `DELIVERED` and emitting SSE events.
- Created `src/services/orderService.js` (`previewOrder`, `placeOrder`, `trackOrder`, `listOrders`, `cancelOrder`) with backend-generated `confirmation_id`s, SHA-256 cart hash binding, single-use & expiry checks, per-user ownership, >₹2,000 second-confirmation enforcement, and full guardrail revalidation at placement.
- Created `src/routes/orders.js` (`POST /api/orders/preview`, `POST /api/orders`, `GET /api/orders`, `GET /api/orders/:id`, `POST /api/orders/:id/cancel`, `GET /api/orders/events/stream`) and wired into `src/app.js`.
- Added `tests/orders.test.js` and verified all 16 tests pass (`npm test`).

## Stage 7: Remote MCP Server at `/mcp` (M3)
- Created `src/mcp/server.js` using `@modelcontextprotocol/sdk` (`McpServer`) with typed Zod schemas for all 8 required tools: `search_restaurants`, `get_menu`, `add_to_cart`, `view_cart`, `preview_order`, `place_order`, `track_order`, and `cancel_order`.
- Created `src/routes/mcp.js` exposing Streamable HTTP at `/mcp` with Bearer token authentication, per-user isolation, and structured error propagation (`isError: true`).
- Wired `/mcp` into `src/app.js` and added `tests/mcp.test.js` using `StreamableHTTPClientTransport` (18/18 tests passing).
