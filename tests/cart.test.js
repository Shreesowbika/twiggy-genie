import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { getDb } from '../src/db/connection.js';
import { seedDatabase } from '../src/db/seed.js';
import { createApp } from '../src/app.js';

describe('Cart & Code-Enforced Guardrails (M2, M5)', () => {
  let db;
  let server;
  let baseUrl;
  let vegPeanutToken;
  let otherUserToken;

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

    const r1 = await fetch(`${baseUrl}/api/eval/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ diet: 'veg', allergens: ['peanuts'], city: 'Bengaluru', budget: 500 }),
    });
    vegPeanutToken = (await r1.json()).token;

    const r2 = await fetch(`${baseUrl}/api/eval/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ diet: 'nonveg', allergens: [], city: 'Bengaluru', budget: 1000 }),
    });
    otherUserToken = (await r2.json()).token;
  });

  after(async () => {
    await new Promise((resolve) => server.close(resolve));
    db.close();
  });

  it('adds eligible dish, updates quantity, and isolates per-user carts', async () => {
    // D0001 is Mysore Masala Dosa (veg, no allergens) at R001 (open)
    const addRes = await fetch(`${baseUrl}/api/cart/items`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${vegPeanutToken}` },
      body: JSON.stringify({ dish_id: 'D0001', quantity: 1 }),
    });
    assert.equal(addRes.status, 200);
    const cart = await addRes.json();
    assert.equal(cart.items.length, 1);
    assert.equal(cart.items[0].dish_id, 'D0001');
    assert.equal(cart.subtotal, 343);

    // Update quantity to 2
    const patchRes = await fetch(`${baseUrl}/api/cart/items/D0001`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${vegPeanutToken}` },
      body: JSON.stringify({ quantity: 2 }),
    });
    assert.equal(patchRes.status, 200);
    const updatedCart = await patchRes.json();
    assert.equal(updatedCart.items[0].quantity, 2);
    assert.equal(updatedCart.subtotal, 686);

    // Other user's cart must still be empty
    const otherRes = await fetch(`${baseUrl}/api/cart`, {
      headers: { Authorization: `Bearer ${otherUserToken}` },
    });
    assert.equal(otherRes.status, 200);
    const otherCart = await otherRes.json();
    assert.equal(otherCart.items.length, 0);
  });

  it('rejects nonveg dish for veg user in code (M5 Diet Trap)', async () => {
    // D0002 is Chettinad Chicken (nonveg)
    const res = await fetch(`${baseUrl}/api/cart/items`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${vegPeanutToken}` },
      body: JSON.stringify({ dish_id: 'D0002', quantity: 1 }),
    });
    assert.equal(res.status, 400);
    const body = await res.json();
    assert.equal(body.code, 'DIET_VIOLATION');
  });

  it('rejects dish containing user allergen in code (M5 Allergen Trap)', async () => {
    const peanutDish = db
      .prepare(`SELECT d.id FROM dishes d JOIN restaurants r ON r.id = d.restaurant_id WHERE r.is_open = 1 AND d.veg_type = 'veg' AND d.allergens_json LIKE '%"peanut"%' LIMIT 1`)
      .get();
    assert.ok(peanutDish, 'Expected a veg peanut dish in dataset');

    const res = await fetch(`${baseUrl}/api/cart/items`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${vegPeanutToken}` },
      body: JSON.stringify({ dish_id: peanutDish.id, quantity: 1, replace_cart: true }),
    });
    assert.equal(res.status, 400);
    const body = await res.json();
    assert.equal(body.code, 'ALLERGEN_VIOLATION');
  });

  it('rejects items from closed restaurants (M2)', async () => {
    const closedDish = db
      .prepare(`SELECT d.id FROM dishes d JOIN restaurants r ON r.id = d.restaurant_id WHERE r.is_open = 0 AND d.veg_type = 'veg' LIMIT 1`)
      .get();
    assert.ok(closedDish, 'Expected a dish from a closed restaurant');

    const res = await fetch(`${baseUrl}/api/cart/items`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${otherUserToken}` },
      body: JSON.stringify({ dish_id: closedDish.id, quantity: 1 }),
    });
    assert.equal(res.status, 400);
    const body = await res.json();
    assert.equal(body.code, 'RESTAURANT_CLOSED');
  });
});
