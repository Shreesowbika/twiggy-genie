import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { getDb } from '../src/db/connection.js';
import { seedDatabase } from '../src/db/seed.js';
import { normalizeAllergens, normalizeDiet } from '../src/utils/normalize.js';

describe('Dataset Seeding & Normalization', () => {
  it('seeds all 120 restaurants and 3000 dishes idempotently with exact IDs', () => {
    const db = getDb(':memory:');
    const first = seedDatabase(db);
    assert.equal(first.restaurants, 120);
    assert.equal(first.dishes, 3000);
    assert.equal(first.openRestaurants, 111);
    assert.equal(first.closedRestaurants, 9);

    // Re-run to verify idempotency
    const second = seedDatabase(db);
    assert.deepEqual(second, first);

    const r001 = db.prepare('SELECT * FROM restaurants WHERE id = ?').get('R001');
    assert.equal(r001.city, 'Bengaluru');
    const d0001 = db.prepare('SELECT * FROM dishes WHERE id = ?').get('D0001');
    assert.equal(d0001.restaurant_id, 'R001');
    assert.equal(d0001.veg_type, 'veg');
    db.close();
  });

  it('normalizes allergen aliases and diets accurately', () => {
    assert.deepEqual(normalizeAllergens(['peanuts', 'Tree Nuts', 'milk']), ['peanut', 'tree_nut', 'dairy']);
    assert.deepEqual(normalizeAllergens(['nuts']), ['peanut', 'tree_nut']);
    assert.equal(normalizeDiet('vegetarian'), 'veg');
    assert.equal(normalizeDiet('Jain'), 'jain');
    assert.equal(normalizeDiet('eggetarian'), 'eggetarian');
    assert.equal(normalizeDiet('non-veg'), 'nonveg');
  });
});
