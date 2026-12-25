import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { getDb } from '../src/db/connection.js';
import { seedDatabase } from '../src/db/seed.js';
import { createApp } from '../src/app.js';
import { stopAllSimulations } from '../src/services/orderSimulator.js';

describe('Remote MCP Server at /mcp (M3)', () => {
  let db;
  let server;
  let baseUrl;
  let token;

  before(async () => {
    db = getDb(':memory:');
    seedDatabase(db);
    const app = createApp(db);
    await new Promise((resolve) => {
      server = app.listen(0, '127.0.0.1', () => {
        baseUrl = `http://127.0.0.1:${server.address().port}`;
        resolve();
      });
    });

    const res = await fetch(`${baseUrl}/api/eval/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        diet: 'veg',
        allergens: ['peanuts'],
        city: 'Bengaluru',
        budget: 600,
      }),
    });
    token = (await res.json()).token;
  });

  after(async () => {
    stopAllSimulations();
    await new Promise((resolve) => server.close(resolve));
    db.close();
  });

  it('rejects unauthenticated requests to /mcp', async () => {
    const res = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'tools/list', id: 1 }),
    });
    assert.equal(res.status, 401);
  });

  it('connects with real MCP StreamableHTTPClientTransport, lists all 8 tools, and runs full order flow', async () => {
    const client = new Client({ name: 'test-mcp-client', version: '1.0.0' });
    const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
      requestInit: {
        headers: { Authorization: `Bearer ${token}` },
      },
    });

    await client.connect(transport);

    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name).sort();
    assert.deepEqual(names, [
      'add_to_cart',
      'cancel_order',
      'get_menu',
      'place_order',
      'preview_order',
      'search_restaurants',
      'track_order',
      'view_cart',
    ]);

    // 1. search_restaurants
    const searchRes = await client.callTool({ name: 'search_restaurants', arguments: { limit: 5 } });
    assert.equal(searchRes.isError, undefined);
    const searchData = JSON.parse(searchRes.content[0].text);
    assert.ok(searchData.restaurants.length > 0);

    // 2. get_menu on R001
    const menuRes = await client.callTool({ name: 'get_menu', arguments: { restaurant_id: 'R001' } });
    const menuData = JSON.parse(menuRes.content[0].text);
    assert.equal(menuData.restaurant.id, 'R001');

    // 3. Reject nonveg dish D0002 via MCP add_to_cart
    const badAdd = await client.callTool({ name: 'add_to_cart', arguments: { dish_id: 'D0002', quantity: 1 } });
    assert.equal(badAdd.isError, true);
    assert.ok(badAdd.content[0].text.includes('DIET_VIOLATION'));

    // 4. Add eligible veg dish D0001
    const goodAdd = await client.callTool({ name: 'add_to_cart', arguments: { dish_id: 'D0001', quantity: 1 } });
    assert.equal(goodAdd.isError, undefined);

    // 5. view_cart
    const cartRes = await client.callTool({ name: 'view_cart', arguments: {} });
    const cartData = JSON.parse(cartRes.content[0].text);
    assert.equal(cartData.items.length, 1);

    // 6. Reject place_order without valid confirmation_id
    const bypassOrder = await client.callTool({
      name: 'place_order',
      arguments: { confirmation_id: 'CONF_fake' },
    });
    assert.equal(bypassOrder.isError, true);

    // 7. preview_order -> place_order -> track_order -> cancel_order
    const prevRes = await client.callTool({ name: 'preview_order', arguments: {} });
    const prevData = JSON.parse(prevRes.content[0].text);
    assert.ok(prevData.confirmation_id.startsWith('CONF_'));

    const placeRes = await client.callTool({
      name: 'place_order',
      arguments: { confirmation_id: prevData.confirmation_id },
    });
    const orderData = JSON.parse(placeRes.content[0].text);
    assert.equal(orderData.status, 'PLACED');

    const trackRes = await client.callTool({
      name: 'track_order',
      arguments: { order_id: orderData.id },
    });
    assert.equal(JSON.parse(trackRes.content[0].text).id, orderData.id);

    const cancelRes = await client.callTool({
      name: 'cancel_order',
      arguments: { order_id: orderData.id, reason: 'MCP test cancel' },
    });
    assert.equal(JSON.parse(cancelRes.content[0].text).status, 'CANCELLED');

    await transport.close();
  });
});
