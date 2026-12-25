# Twiggy Genie — Architecture

## 1. System Architecture Diagram

```mermaid
flowchart LR
  User["User (Web Browser)"] -->|SSE / REST| WebUI["Genie Web App (public/)"]
  ExtClient["External MCP Client (Claude / Cursor / Inspector)"] -->|Streamable HTTP POST /mcp| MCPRouter["MCP Router (src/routes/mcp.js)"]
  WebUI -->|POST /api/chat/stream| Agent["Genie Agent (src/agent/genieAgent.js)"]
  MCPRouter -->|Bearer Auth| AuthMW["Auth Middleware (src/middleware/auth.js)"]
  Agent --> Services
  MCPRouter --> MCPServer["McpServer (8 Typed Tools)"] --> Services

  subgraph Services["Authoritative Commerce & Guardrail Layer"]
    Catalog["catalogService (Search, ETA, Menu)"]
    Cart["cartService (Diet & Allergen Blocks)"]
    Order["orderService (Confirmation IDs & Ownership)"]
    Sim["orderSimulator (PLACED -> DELIVERED)"]
  end

  Services --> DB[("SQLite (node:sqlite)")]
  Sim -->|SSE Events| WebUI
```

---

## 2. Database Schema (`src/db/schema.js`)

- **`users`**: `id`, `email`, `password_hash`, `name`, `city`, `address`, `lat`, `lng`, `diet` (`veg|jain|eggetarian|nonveg`), `allergens_json`, `default_budget`, `is_eval_user`.
- **`restaurants`**: `id` (`R001`–`R120`), `name`, `city`, `cuisine`, `description`, `lat`, `lng`, `rating`, `open_hours`, `is_open`, `price_band`.
- **`dishes`**: `id` (`D0001`–`D3000`), `restaurant_id`, `name`, `veg_type` (`veg|egg|nonveg`), `jain_friendly`, `spice_level` (`1–5`), `allergens_json`, `price`, `prep_minutes`, `rating`.
- **`carts`** & **`cart_items`**: 1:1 cart per `user_id`, single-restaurant constraint, `quantity`, `unit_price`.
- **`confirmations`**: `id` (`CONF_<uuid>`), `user_id`, `cart_id`, `cart_hash` (SHA-256), `total_amount`, `requires_high_value_confirm`, `expires_at`, `used_at`, `invalidated_at`.
- **`orders`** & **`order_items`**: `id` (`ORD_<hex>`), `user_id`, `restaurant_id`, `confirmation_id`, `status`, `subtotal`, `delivery_fee`, `taxes`, `total_amount`, `eta_minutes`, `delivery_address`.
- **`group_carts`**: `share_code` (`GRP_<hex>`), `owner_user_id`, `cart_id`.

---

## 3. Authentication & Per-User Isolation

- Passwords are hashed with `crypto.scryptSync` + 16-byte random salt and verified with `crypto.timingSafeEqual`.
- Bearer tokens are HMAC-SHA256 JWTs signed with `JWT_SECRET`.
- `requireAuth` / `authenticateRequest` derives `req.user` exclusively from the verified token's `sub` claim looked up in `users`. Client-supplied user IDs are never trusted.
- Cart, confirmation, order tracking, and cancellation services all verify `record.user_id === user.id` (returning `403 Forbidden` on mismatch).

---

## 4. MCP Tool Contracts (`src/mcp/server.js`)

| Tool | Inputs (Zod-typed) | Behaviour |
| --- | --- | --- |
| `search_restaurants` | `city?`, `cuisine?`, `query?`, `veg_only?`, `max_price?`, `min_rating?`, `max_eta?`, `limit?` | Filters open restaurants, computes Haversine travel + `prep_minutes` ETA, checks profile compatibility |
| `get_menu` | `restaurant_id`, `safe_only?`, `max_price?`, `min_spice?`, `max_spice?`, `query?` | Returns restaurant metadata + 25 dishes with `diet_compatible`, `allergen_safe`, `eta_minutes` |
| `add_to_cart` | `dish_id`, `quantity`, `replace_cart?` | Enforces open restaurant, diet, and allergen rules in code; invalidates stale confirmations |
| `view_cart` | `{}` | Returns cart items, ₹30 delivery fee, 5% tax, total, ETA, budget & >₹2,000 flags |
| `preview_order` | `{}` | Revalidates cart and issues a backend `confirmation_id` bound to `user_id` and `cart_hash` |
| `place_order` | `confirmation_id`, `high_value_confirmed?` | Validates confirmation ID, enforces >₹2,000 second confirmation, creates `PLACED` order |
| `track_order` | `order_id` | Returns live order status and items for the owning user |
| `cancel_order` | `order_id`, `reason?` | Cancels `PLACED` or `ACCEPTED` orders and stops the simulator |

---

## 5. Order Preview & Confirmation-ID Flow

1. `preview_order` computes a SHA-256 `cart_hash` of `{ restaurant_id, sorted items }`, invalidates any prior unused confirmations for that cart, and stores a new `CONF_<uuid>` with a 5-minute TTL.
2. Any cart mutation (`add_to_cart`, quantity update, `clearCart`) immediately sets `invalidated_at` on unused confirmations.
3. `place_order` verifies:
   - Confirmation exists and `user_id === user.id`
   - `used_at` is `NULL` (prevents replay)
   - `invalidated_at` is `NULL` and `expires_at > now`
   - Current cart's SHA-256 `cart_hash` matches `conf.cart_hash`
   - If `total_amount > 2000`, `high_value_confirmed === true`
4. **Why it lives in code**: Keeping `confirmation_id` generation, binding, expiry, and single-use locking in backend SQLite transactions prevents prompt injection or LLM hallucination from bypassing user approval or altering cart contents after preview.

---

## 6. Guardrail Enforcement

- **Allergens**: `normalizeAllergens` maps aliases (`peanuts` → `peanut`, `nuts` → `peanut` + `tree_nut`, `milk` → `dairy`). `add_to_cart` and `place_order` reject any dish whose allergens intersect `user.allergens` (`ALLERGEN_VIOLATION`).
- **Diet**: `isDishAllowedForDiet` enforces `jain` (`veg` + `jain_friendly`), `veg` (`veg`), `eggetarian` (`veg` | `egg`), and `nonveg` in code (`DIET_VIOLATION`).
- **Closed Restaurants**: `is_open === 0` blocks `add_to_cart` and `place_order` (`RESTAURANT_CLOSED`).
- **Prompt Injection**: `sanitizeUntrustedText` strips instruction-override patterns from restaurant descriptions, and the agent treats all catalog text strictly as untrusted data.

---

## 7. Order Lifecycle & Simulator (`src/services/orderSimulator.js`)

Orders start at `PLACED` and advance automatically every `SIMULATOR_STEP_MS` through:
`PLACED` → `ACCEPTED` → `PREPARING` → `OUT_FOR_DELIVERY` → `DELIVERED`.
State transitions emit events to `orderEvents`, streamed to the browser over `GET /api/orders/events/stream` (SSE).

---

## 8. Design Trade-offs

- **SQLite (`node:sqlite`) vs external DB**: Zero-config, transactional, single-file persistence ideal for fast deployment and reproducible evals; can be swapped for Postgres without changing service interfaces.
- **Stateless Streamable HTTP `/mcp`**: Avoids session-affinity issues across restarts/proxies so any external MCP client or eval harness can connect reliably with a Bearer token.
- **Deterministic local NLU + optional LLM**: Guarantees 0-cost, sub-10ms, reproducible evaluations and offline reliability while supporting Gemini/OpenAI keys via `.env`.
