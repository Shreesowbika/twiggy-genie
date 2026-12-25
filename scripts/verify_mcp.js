import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { getDb } from '../src/db/connection.js';
import { seedDatabase } from '../src/db/seed.js';
import { createApp } from '../src/app.js';
import { stopAllSimulations } from '../src/services/orderSimulator.js';

async function verifyMcp() {
  const targetUrl = process.env.MCP_BASE_URL;
  let db;
  let server;
  let baseUrl = targetUrl;

  if (!baseUrl) {
    db = getDb(':memory:');
    seedDatabase(db);
    const app = createApp(db);
    server = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  }

  try {
    const tokenRes = await fetch(`${baseUrl}/api/eval/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ diet: 'veg', allergens: ['peanuts'], city: 'Bengaluru', budget: 500 }),
    });
    const { token } = await tokenRes.json();

    const client = new Client({ name: 'external-mcp-verifier', version: '1.0.0' });
    const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
    });

    await client.connect(transport);
    const { tools } = await client.listTools();
    console.log('Connected to /mcp. Tools:', tools.map((t) => t.name).join(', '));

    const search = await client.callTool({ name: 'search_restaurants', arguments: { limit: 2 } });
    const searchData = JSON.parse(search.content[0].text);
    console.log('search_restaurants returned:', searchData.count, 'restaurants');

    await transport.close();
    console.log('MCP Streamable HTTP verification PASSED.');
  } finally {
    if (server) {
      stopAllSimulations();
      await new Promise((resolve) => server.close(resolve));
      db.close();
    }
  }
}

verifyMcp().catch((err) => {
  console.error(err);
  process.exit(1);
});
