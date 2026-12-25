import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { getDb } from '../src/db/connection.js';
import { seedDatabase } from '../src/db/seed.js';
import { createApp } from '../src/app.js';

describe('Commerce API: Restaurant Search, ETA & Menus (M2)', () => {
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
        budget: 400,
      }),
    });
    token = (await res.json()).token;
  });

  after(async () => {
    await new Promise((resolve) => server.close(resolve));
    db.close();
  });

  it('searches open restaurants in user city with ETA and filters', async () => {
    const res = await fetch(`${baseUrl}/api/restaurants?max_eta=45&min_rating=4.0`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.ok(data.count > 0);
    for (const r of data.restaurants) {
      assert.equal(r.city, 'Bengaluru');
      assert.equal(r.is_open, true);
      assert.ok(r.rating >= 4.0);
      assert.ok(r.eta_minutes <= 45);
      assert.ok(typeof r.distance_km === 'number');
    }
  });

  it('returns menu for R001 with structured dish safety flags and ETA', async () => {
    const res = await fetch(`${baseUrl}/api/restaurants/R001/menu`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.restaurant.id, 'R001');
    assert.equal(data.dishes.length, 25);

    const nonVegDish = data.dishes.find((d) => d.veg_type === 'nonveg');
    if (nonVegDish) {
      assert.equal(nonVegDish.diet_compatible, false);
      assert.equal(nonVegDish.eligible, false);
    }

    const peanutDish = data.dishes.find((d) => d.allergens.includes('peanut'));
    if (peanutDish) {
      assert.equal(peanutDish.allergen_safe, false);
      assert.deepEqual(peanutDish.conflicting_allergens, ['peanut']);
    }
  });

  it('filters safe_only dishes on menu', async () => {
    const res = await fetch(`${baseUrl}/api/restaurants/R001/menu?safe_only=true`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(res.status, 200);
    const data = await res.json();
    for (const d of data.dishes) {
      assert.equal(d.veg_type, 'veg');
      assert.ok(!d.allergens.includes('peanut'));
      assert.equal(d.eligible, true);
    }
  });
});
