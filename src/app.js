import express from 'express';
import { createAuthRouter } from './routes/auth.js';
import { createRestaurantsRouter } from './routes/restaurants.js';
import { createCartRouter } from './routes/cart.js';
import { createOrdersRouter } from './routes/orders.js';
import { createMcpRouter } from './routes/mcp.js';
import { createAgentRouter } from './routes/agent.js';

/**
 * Creates and configures the Express application.
 * @param {import('node:sqlite').DatabaseSync} db
 */
export function createApp(db) {
  const app = express();
  app.use(express.json({ limit: '1mb' }));

  app.get('/health', (_req, res) => {
    res.json({ status: 'ok', service: 'twiggy-genie' });
  });

  app.use(createAuthRouter(db));
  app.use(createRestaurantsRouter(db));
  app.use(createCartRouter(db));
  app.use(createOrdersRouter(db));
  app.use(createMcpRouter(db));
  app.use(createAgentRouter(db));

  return app;
}
