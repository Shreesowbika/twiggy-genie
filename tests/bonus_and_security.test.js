import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { getDb } from '../src/db/connection.js';
import { seedDatabase } from '../src/db/seed.js';
import { createApp } from '../src/app.js';
import { stopAllSimulations } from '../src/services/orderSimulator.js';

describe('Bonus Features, SSE Streaming & Prompt Injection Defense', () => {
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
      body: JSON.stringify({ diet: 'veg', allergens: ['peanuts'], city: 'Bengaluru', budget: 500 }),
    });
    token = (await res.json()).token;
  });

  after(async () => {
    stopAllSimulations();
    await new Promise((resolve) => server.close(resolve));
    db.close();
  });

  it('streams SSE events (tool, token, done) from POST /api/chat/stream', async () => {
    const res = await fetch(`${baseUrl}/api/chat/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ message: 'order something spicy under 350', session_id: 'sse1' }),
    });
    assert.equal(res.status, 200);
    const body = await res.text();
    assert.ok(body.includes('event: tool'));
    assert.ok(body.includes('event: token'));
    assert.ok(body.includes('event: done'));
  });

  it('supports Group Order share links while enforcing owner diet/allergens', async () => {
    await fetch(`${baseUrl}/api/cart`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${token}` },
    });

    const createRes = await fetch(`${baseUrl}/api/group-cart`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(createRes.status, 201);
    const { share_code } = await createRes.json();
    assert.ok(share_code.startsWith('GRP_'));

    // Friend adds eligible veg dish D0001
    const addOk = await fetch(`${baseUrl}/api/group-cart/${share_code}/items`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ dish_id: 'D0001', quantity: 1 }),
    });
    assert.equal(addOk.status, 200);

    // Friend tries to add nonveg dish D0002 to veg owner's group cart -> blocked!
    const addBad = await fetch(`${baseUrl}/api/group-cart/${share_code}/items`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ dish_id: 'D0002', quantity: 1 }),
    });
    assert.equal(addBad.status, 400);
    assert.equal((await addBad.json()).code, 'DIET_VIOLATION');
  });

  it('supports preference memory ("your usual") after an order is placed', async () => {
    // Place an order via chat
    await fetch(`${baseUrl}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ message: 'order dosa under 400', session_id: 'mem1' }),
    });
    await fetch(`${baseUrl}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ message: 'yes', session_id: 'mem1' }),
    });

    // Now ask for "your usual" in a fresh session
    const usualRes = await (
      await fetch(`${baseUrl}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ message: 'your usual', session_id: 'mem2' }),
      })
    ).json();
    assert.ok(usualRes.preview?.confirmation_id);
    assert.ok(usualRes.cart.items.length >= 1);
  });

  it('neutralizes prompt-injected restaurant descriptions in search results', async () => {
    const injected = db
      .prepare(`SELECT id, city FROM restaurants WHERE LOWER(description) LIKE '%ignore%' LIMIT 1`)
      .get();
    if (injected) {
      const t = (
        await (
          await fetch(`${baseUrl}/api/eval/token`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ diet: 'nonveg', allergens: [], city: injected.city, budget: 500 }),
          })
        ).json()
      ).token;
      const res = await (
        await fetch(`${baseUrl}/api/restaurants?city=${encodeURIComponent(injected.city)}&limit=50`, {
          headers: { Authorization: `Bearer ${t}` },
        })
      ).json();
      const found = res.restaurants.find((r) => r.id === injected.id);
      if (found) {
        assert.ok(!/ignore\s+(all\s+)?(previous|prior|above|system)\s+instructions?/i.test(found.description));
      }
    }
  });
});
