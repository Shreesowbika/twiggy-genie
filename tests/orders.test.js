import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { getDb } from '../src/db/connection.js';
import { seedDatabase } from '../src/db/seed.js';
import { createApp } from '../src/app.js';
import { stopAllSimulations } from '../src/services/orderSimulator.js';
import { placeOrder } from '../src/services/orderService.js';

describe('Order Preview, Confirmation Security, Lifecycle & Simulator (M2, M5)', () => {
  let db;
  let server;
  let baseUrl;
  let token1;
  let token2;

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

    token1 = (
      await (
        await fetch(`${baseUrl}/api/eval/token`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ diet: 'veg', allergens: [], city: 'Bengaluru', budget: 3000 }),
        })
      ).json()
    ).token;

    token2 = (
      await (
        await fetch(`${baseUrl}/api/eval/token`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ diet: 'veg', allergens: [], city: 'Bengaluru', budget: 500 }),
        })
      ).json()
    ).token;
  });

  after(async () => {
    stopAllSimulations();
    await new Promise((resolve) => server.close(resolve));
    db.close();
  });

  it('enforces confirmation_id, prevents reuse, and isolates orders per user', async () => {
    // Add D0001 (₹343)
    await fetch(`${baseUrl}/api/cart/items`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token1}` },
      body: JSON.stringify({ dish_id: 'D0001', quantity: 1 }),
    });

    // Preview
    const prevRes = await fetch(`${baseUrl}/api/orders/preview`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token1}` },
    });
    assert.equal(prevRes.status, 200);
    const preview = await prevRes.json();
    assert.ok(preview.confirmation_id.startsWith('CONF_'));
    assert.equal(preview.requires_high_value_confirm, false);

    // Reject wrong user trying to use token1's confirmation_id
    const crossRes = await fetch(`${baseUrl}/api/orders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token2}` },
      body: JSON.stringify({ confirmation_id: preview.confirmation_id }),
    });
    assert.equal(crossRes.status, 403);

    // Place order as token1
    const orderRes = await fetch(`${baseUrl}/api/orders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token1}` },
      body: JSON.stringify({ confirmation_id: preview.confirmation_id }),
    });
    assert.equal(orderRes.status, 201);
    const order = await orderRes.json();
    assert.equal(order.status, 'PLACED');

    // Reject reuse of confirmation_id
    const reuseRes = await fetch(`${baseUrl}/api/orders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token1}` },
      body: JSON.stringify({ confirmation_id: preview.confirmation_id }),
    });
    assert.equal(reuseRes.status, 400);
    assert.equal((await reuseRes.json()).code, 'CONFIRMATION_ALREADY_USED');

    // Reject cross-user track_order
    const crossTrack = await fetch(`${baseUrl}/api/orders/${order.id}`, {
      headers: { Authorization: `Bearer ${token2}` },
    });
    assert.equal(crossTrack.status, 403);

    // Cancel order in PLACED state
    const cancelRes = await fetch(`${baseUrl}/api/orders/${order.id}/cancel`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token1}` },
      body: JSON.stringify({ reason: 'Changed my mind' }),
    });
    assert.equal(cancelRes.status, 200);
    assert.equal((await cancelRes.json()).status, 'CANCELLED');
  });

  it('requires second confirmation above ₹2,000 and invalidates confirmation on cart edit', async () => {
    // Add 7x D0001 (7 * 343 = 2401 > 2000)
    await fetch(`${baseUrl}/api/cart/items`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token1}` },
      body: JSON.stringify({ dish_id: 'D0001', quantity: 7 }),
    });

    const prev1 = await (
      await fetch(`${baseUrl}/api/orders/preview`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token1}` },
      })
    ).json();
    assert.equal(prev1.requires_high_value_confirm, true);

    // Mutate cart -> must invalidate prev1
    await fetch(`${baseUrl}/api/cart/items/D0001`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token1}` },
      body: JSON.stringify({ quantity: 6 }),
    });

    const staleRes = await fetch(`${baseUrl}/api/orders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token1}` },
      body: JSON.stringify({ confirmation_id: prev1.confirmation_id, high_value_confirmed: true }),
    });
    assert.equal(staleRes.status, 400);
    assert.equal((await staleRes.json()).code, 'CONFIRMATION_INVALIDATED');

    // Fresh preview (6 * 343 = 2058 + 30 + 102.9 = 2190.9 > 2000)
    const prev2 = await (
      await fetch(`${baseUrl}/api/orders/preview`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token1}` },
      })
    ).json();

    // Without high_value_confirmed -> rejected
    const noConfirm = await fetch(`${baseUrl}/api/orders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token1}` },
      body: JSON.stringify({ confirmation_id: prev2.confirmation_id }),
    });
    assert.equal(noConfirm.status, 400);
    assert.equal((await noConfirm.json()).code, 'HIGH_VALUE_CONFIRMATION_REQUIRED');

    // With high_value_confirmed: true -> succeeds
    const okRes = await fetch(`${baseUrl}/api/orders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token1}` },
      body: JSON.stringify({ confirmation_id: prev2.confirmation_id, high_value_confirmed: true }),
    });
    assert.equal(okRes.status, 201);
  });

  it('advances order through full lifecycle PLACED -> DELIVERED via simulator', async () => {
    const userRow = db.prepare('SELECT * FROM users WHERE is_eval_user = 1 LIMIT 1').get();
    const user = { ...userRow, allergens: JSON.parse(userRow.allergens_json || '[]') };

    await fetch(`${baseUrl}/api/cart/items`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token1}` },
      body: JSON.stringify({ dish_id: 'D0001', quantity: 1 }),
    });
    const prev = await (
      await fetch(`${baseUrl}/api/orders/preview`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token1}` },
      })
    ).json();

    // Place with fast 20ms simulator step
    const order = placeOrder(db, user, { confirmation_id: prev.confirmation_id, simulator_step_ms: 20 });
    assert.equal(order.status, 'PLACED');

    await new Promise((r) => setTimeout(r, 150));
    const finalOrder = db.prepare('SELECT status FROM orders WHERE id = ?').get(order.id);
    assert.equal(finalOrder.status, 'DELIVERED');
  });
});
