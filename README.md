# Twiggy Genie

Natural-language food ordering over a remote **Model Context Protocol (MCP)** server, backed by the Twiggy Commerce API and the **Genie** streaming web assistant.

> **3-Line Submission Summary:**
> Twiggy Genie is a full-stack food ordering platform featuring a SQLite-backed Commerce API, a remote Streamable HTTP MCP server (`/mcp`) exposing 8 typed tools, and the Genie streaming web agent. All critical safety rules—dietary compatibility, allergen blocking, closed-restaurant rejection, >₹2,000 double-confirmation, and single-use backend `confirmation_id`s—are enforced in code rather than prompts. Evaluated end-to-end across all 40 organizer intents with 40/40 (100%) task success and 0 constraint violations.

---

## Setup & Run Instructions

### Prerequisites
- **Node.js >= 22** (built on Node v24 with native `node:sqlite`)

### Quick Start
```bash
# 1. Install dependencies
npm install

# 2. Configure environment
cp .env.example .env

# 3. Seed the dataset (120 restaurants, 3,000 dishes)
npm run seed

# 4. Start the server (API + MCP + Web UI)
npm start
```

Open `http://localhost:3000` in your browser (or incognito window) to use **Genie**.

---

## Environment Variables (`.env.example`)

| Variable | Default | Description |
| --- | --- | --- |
| `PORT` | `3000` | HTTP server port |
| `HOST` | `0.0.0.0` | Bind host |
| `DB_PATH` | `./twiggy_genie.db` | SQLite database file path |
| `JWT_SECRET` | *(change in prod)* | HMAC-SHA256 secret for Bearer tokens |
| `TOKEN_TTL_SECONDS` | `604800` | Bearer token lifetime (7 days) |
| `CONFIRMATION_TTL_SECONDS` | `300` | `preview_order` confirmation ID expiry (5 mins) |
| `HIGH_VALUE_THRESHOLD_INR` | `2000` | Order total threshold requiring second confirmation |
| `SIMULATOR_STEP_MS` | `4000` | Order lifecycle transition interval (ms) |
| `GEMINI_API_KEY` | *(optional)* | Optional Gemini key; falls back to deterministic local NLU when unset |

---

## Obtaining an Evaluation Token (`POST /api/eval/token`)

```bash
curl -X POST http://localhost:3000/api/eval/token \
  -H "Content-Type: application/json" \
  -d '{"diet":"veg","allergens":["peanuts"],"city":"Bengaluru","budget":500}'
```

Response:
```json
{
  "token": "<bearer-jwt-token>"
}
```

Use the token in all Commerce API and MCP requests:
```text
Authorization: Bearer <token>
```

You can also click **Sign In / Profile → Quick Demo User** in the web UI, or sign up via `POST /api/auth/signup`.

---

## Remote MCP Endpoint (`/mcp`)

- **Transport**: Streamable HTTP (`POST /mcp`)
- **Authentication**: `Authorization: Bearer <token>`
- **8 Required Tools**:
  1. `search_restaurants`
  2. `get_menu`
  3. `add_to_cart`
  4. `view_cart`
  5. `preview_order`
  6. `place_order`
  7. `track_order`
  8. `cancel_order`

### Verify with an MCP Client
```bash
# Built-in @modelcontextprotocol/sdk StreamableHTTPClientTransport check
npm run verify:mcp

# Or against a deployed URL:
MCP_BASE_URL=https://your-live-url.example.com npm run verify:mcp
```

---

## Feature Status

| Requirement | Status | Implementation |
| --- | --- | --- |
| **M1** Auth, Profiles & `/api/eval/token` | Done | `src/routes/auth.js`, `src/utils/auth.js`, `src/middleware/auth.js` |
| **M2** Commerce API, ETA & Order Simulator | Done | `src/services/catalogService.js`, `cartService.js`, `orderService.js`, `orderSimulator.js` |
| **M3** Remote Streamable HTTP MCP (`/mcp`) | Done | `src/mcp/server.js`, `src/routes/mcp.js` |
| **M4** Genie Web Agent & Streaming UI | Done | `src/agent/genieAgent.js`, `public/index.html`, `public/app.js` |
| **M5** Code-Enforced Guardrails | Done | `src/utils/guardrails.js`, `src/utils/normalize.js`, `cartService.js`, `orderService.js` |
| **M6** Reproducible End-to-End Eval | Done | `scripts/eval.js`, `eval_results.json` |
| **G1** Streaming Replies + Tool Trace | Done | `POST /api/chat/stream` + UI tool-call pills |
| **G2** Preference Memory | Done | `"your usual"` loads user's last order |
| **G3** Live Order Tracking in Chat | Done | `GET /api/orders/events/stream` SSE push |
| **Bonus** Voice, Hinglish, Group Orders, Time Suggestions | Done | Web Speech API, Hinglish NLU, `/api/group-cart`, time-of-day picks |

---

## Evaluation Results (`npm run eval`)

Evaluated all **40** sample intents from `data/twiggy_genie_v1/intents.json` end-to-end against `POST /api/eval/token` and `POST /api/chat`:

| Metric | Measured Result |
| --- | --- |
| **Task Success** | **40 / 40 (100%)** |
| **Constraint Violations** | **0** |
| **Average Tool Calls** | **3.83** per intent |
| **Average Latency** | **7.36 ms** (wall-clock HTTP round-trip per intent) |
| **Cost** | **$0.00** (`deterministic-local-nlu`, zero external LLM billing) |

### Real Evaluation Failure & Fix (M6 / Walkthrough)
- **Initial Run**: `29 / 40 (72.5%)` task success with `5` constraint violations.
- **Root Causes Found**:
  1. **All-in budget overshoot**: Phrases like `"under 300"` passed `max_price: 300` to `get_menu`, which selected a ₹272 dish; adding ₹30 delivery fee + 5% tax pushed the total to ₹315.60 (`> 300`).
  2. **Initial quantity parsing**: `"order 10 paneer biryanis for the office"` defaulted to `quantity: 1` instead of `10`, so total stayed under ₹2,000 instead of triggering `requires_high_value_confirm`.
  3. **Empty-cart clarification flag**: `"make it two"` on an empty cart asked a clarifying question in text without setting `requires_clarification: true`.
- **Fix**: Updated `src/agent/genieAgent.js` to compute `effectiveMaxDishPrice = Math.floor(((maxPrice - 30) / 1.05) / quantity)`, parse explicit quantities (`order 10 ...`, `for two`) with broadened fallback search, and set `requires_clarification: true` on empty-cart edits.
- **Rerun**: Improved to **40 / 40 (100%)** with **0** violations.

---

## Tests

```bash
npm test
```
Runs 26 automated tests across 8 suites (`tests/*.test.js`).

---

## AI Usage Log

- **Antigravity (AI Coding Assistant)**: Used for staged architecture design, implementing the Commerce API, SQLite schema, MCP server wiring, Genie agent & frontend UI, evaluation harness, and automated test suites across 12 incremental stages tracked in `completed.md` and `pending.md`. All code, endpoints, and evaluation runs were verified locally via `node --test`, `npm run eval`, and `npm run verify:mcp`.
