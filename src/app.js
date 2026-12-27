import path from 'node:path';
import express from 'express';
import { config } from './config.js';
import { createAuthRouter } from './routes/auth.js';
import { createRestaurantsRouter } from './routes/restaurants.js';
import { createCartRouter } from './routes/cart.js';
import { createOrdersRouter } from './routes/orders.js';
import { createMcpRouter } from './routes/mcp.js';
import { createAgentRouter } from './routes/agent.js';
import { createGoalsRouter } from './routes/goals.js';

/**
 * Creates and configures the Express application.
 * @param {import('node:sqlite').DatabaseSync} db
 */
export function createApp(db) {
  const app = express();
  app.use(express.json({ limit: '1mb' }));
  app.use(express.static(path.join(config.rootDir, 'public')));

  app.get('/health', (_req, res) => {
    res.json({ status: 'ok', service: 'twiggy-genie' });
  });

  app.use(createAuthRouter(db));
  app.use(createRestaurantsRouter(db));
  app.use(createCartRouter(db));
  app.use(createOrdersRouter(db));
  app.use(createMcpRouter(db));
  app.use(createAgentRouter(db));
  app.use(createGoalsRouter(db));

  return app;
}
