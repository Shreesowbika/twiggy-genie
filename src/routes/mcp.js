import { Router } from 'express';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { authenticateRequest } from '../middleware/auth.js';
import { createTwiggyMcpServer } from '../mcp/server.js';

export function createMcpRouter(db) {
  const router = Router();

  router.all('/mcp', async (req, res) => {
    const user = authenticateRequest(db, req.headers.authorization);
    if (!user) {
      return res.status(401).json({
        jsonrpc: '2.0',
        error: { code: -32001, message: 'Unauthorized: valid Bearer token required' },
        id: null,
      });
    }

    if (req.method === 'GET' || req.method === 'DELETE') {
      return res.status(405).json({
        jsonrpc: '2.0',
        error: { code: -32000, message: 'Method not allowed in stateless Streamable HTTP mode; use POST /mcp' },
        id: null,
      });
    }

    const server = createTwiggyMcpServer(db, user);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
    });

    res.on('close', () => {
      transport.close().catch(() => {});
      server.close().catch(() => {});
    });

    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (err) {
      if (!res.headersSent) {
        res.status(500).json({
          jsonrpc: '2.0',
          error: { code: -32603, message: err?.message || 'Internal MCP server error' },
          id: null,
        });
      }
    }
  });

  return router;
}
