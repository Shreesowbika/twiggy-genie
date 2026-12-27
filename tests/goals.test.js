import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { getDb } from '../src/db/connection.js';
import { seedDatabase } from '../src/db/seed.js';
import { createApp } from '../src/app.js';
import { stopAllSimulations } from '../src/services/orderSimulator.js';
import { checkGoals, getIstContext, upsertUserGoal } from '../src/services/goalService.js';

describe('Diet Guard (Opt-In Personal Food Goals)', () => {
  let db;
  let server;
  let baseUrl;
  let token;
  let user;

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
      body: JSON.stringify({ diet: 'nonveg', allergens: ['peanut'], city: 'Bengaluru', budget: 500 }),
    });
    token = (await res.json()).token;
    const prof = await (
      await fetch(`${baseUrl}/api/profile`, { headers: { Authorization: `Bearer ${token}` } })
    ).json();
    user = prof.user;
  });

  after(async () => {
    stopAllSimulations();
    await new Promise((resolve) => server.close(resolve));
    db.close();
  });

  it('produces no warnings when no goals are set (off by default)', async () => {
    const cartRes = await fetch(`${baseUrl}/api/cart/items`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ dish_id: 'D0001', quantity: 1 }),
    });
    const cart = await cartRes.json();
    assert.deepEqual(cart.goal_warnings, []);

    const prevRes = await fetch(`${baseUrl}/api/orders/preview`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(prevRes.status, 200);
    const prev = await prevRes.json();
    assert.ok(prev.confirmation_id);
    assert.deepEqual(prev.goal_warnings, []);
  });

  it('warns on weekly budget in Gentle mode and blocks preview in Strict mode', async () => {
    // Set weekly_budget to 300 in Gentle mode (D0001 total is ~390)
    const gRes = await fetch(`${baseUrl}/api/goals`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ type: 'weekly_budget', limit_value: 300, mode: 'gentle', tone: 'casual' }),
    });
    assert.equal(gRes.status, 201);
    const goalId = (await gRes.json()).goal.id;

    // Gentle mode: preview_order issues confirmation_id AND returns goal_warnings
    const prevGentle = await fetch(`${baseUrl}/api/orders/preview`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(prevGentle.status, 200);
    const gentleData = await prevGentle.json();
    assert.ok(gentleData.confirmation_id);
    assert.equal(gentleData.goal_warnings.length, 1);
    assert.ok(gentleData.goal_warnings[0].message.includes('Bro,'));

    // Switch to Strict mode: preview_order must return 400 GOAL_LIMIT and NO confirmation_id
    await fetch(`${baseUrl}/api/goals/${goalId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ mode: 'strict' }),
    });

    const prevStrict = await fetch(`${baseUrl}/api/orders/preview`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(prevStrict.status, 400);
    const strictData = await prevStrict.json();
    assert.equal(strictData.code, 'GOAL_LIMIT');
    assert.equal(strictData.confirmation_id, undefined);

    // Clean up goal
    await fetch(`${baseUrl}/api/goals/${goalId}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${token}` },
    });
  });

  it('excludes cancelled orders from weekly budget and resets on Monday IST', () => {
    upsertUserGoal(db, user.id, { type: 'weekly_budget', limit_value: 500, mode: 'gentle' });
    // Insert a cancelled order of 1000 and an active order of 200 this week
    db.prepare(`
      INSERT INTO orders (id, user_id, restaurant_id, confirmation_id, status, subtotal, delivery_fee, taxes, total_amount, eta_minutes, delivery_address)
      VALUES ('ORD_C1', ?, 'R001', 'CONF_C1', 'CANCELLED', 900, 30, 70, 1000, 20, 'BLR')
    `).run(user.id);
    db.prepare(`
      INSERT INTO orders (id, user_id, restaurant_id, confirmation_id, status, subtotal, delivery_fee, taxes, total_amount, eta_minutes, delivery_address)
      VALUES ('ORD_A1', ?, 'R001', 'CONF_A1', 'DELIVERED', 160, 30, 10, 200, 20, 'BLR')
    `).run(user.id);

    // Cart of 250 -> 200 + 250 = 450 <= 500 (cancelled 1000 is ignored!)
    const warningsOk = checkGoals(db, user, {
      restaurant: { id: 'R001' },
      total_amount: 250,
      items: [{ dish_id: 'D0001', name: 'Dosa', veg_type: 'veg', spice_level: 2, allergens: [], quantity: 1 }],
    });
    assert.equal(warningsOk.length, 0);

    // Verify IST Monday reset boundary
    const istCtx = getIstContext(new Date('2026-12-27T10:00:00Z')); // Sunday IST
    assert.equal(istCtx.dayName, 'sunday');
    assert.ok(istCtx.weekStartSqlite.startsWith('2026-12-20 18:30:00')); // Monday 00:00 IST = Sunday 18:30 UTC

    // Delete goal
    db.prepare('DELETE FROM user_goals WHERE user_id = ?').run(user.id);
  });

  it('checks treats_per_week, max_spice, veg_days (IST), late_night_cutoff (IST), and cut_down_allergens', () => {
    upsertUserGoal(db, user.id, { type: 'treats_per_week', limit_value: 2, mode: 'gentle' });
    upsertUserGoal(db, user.id, { type: 'max_spice', limit_value: 3, mode: 'gentle' });
    upsertUserGoal(db, user.id, { type: 'veg_days', limit_value: ['tuesday'], mode: 'gentle' });
    upsertUserGoal(db, user.id, { type: 'late_night_cutoff', limit_value: '22:00', mode: 'gentle' });
    upsertUserGoal(db, user.id, { type: 'cut_down_allergens', limit_value: ['dairy'], mode: 'gentle' });

    // Tuesday 22:30 IST = Tuesday 17:00 UTC
    const tuesdayLateIst = new Date('2026-12-22T17:00:00Z');
    const warnings = checkGoals(
      db,
      user,
      {
        restaurant: { id: 'R001' },
        total_amount: 600,
        items: [
          { dish_id: 'D9991', name: 'Gulab Jamun', veg_type: 'veg', spice_level: 1, allergens: ['dairy'], quantity: 3 },
          { dish_id: 'D0002', name: 'Chettinad Chicken', veg_type: 'nonveg', spice_level: 5, allergens: [], quantity: 1 },
        ],
      },
      tuesdayLateIst
    );

    const types = warnings.map((w) => w.type).sort();
    assert.deepEqual(types, [
      'cut_down_allergens',
      'late_night_cutoff',
      'max_spice',
      'treats_per_week',
      'veg_days',
    ]);
    db.prepare('DELETE FROM user_goals WHERE user_id = ?').run(user.id);
  });

  it('supports setting a goal in chat with confirmation and keeps group carts private', async () => {
    const t1 = await (
      await fetch(`${baseUrl}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ message: 'keep me to 2 desserts a week', session_id: 'goal_chat' }),
      })
    ).json();
    assert.equal(t1.requires_clarification, true);

    const t2 = await (
      await fetch(`${baseUrl}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ message: 'yes', session_id: 'goal_chat' }),
      })
    ).json();
    assert.equal(t2.goal.type, 'treats_per_week');
    assert.equal(t2.goal.limit_value, 2);

    // Group cart must not expose owner's goal_warnings
    const gcRes = await (
      await fetch(`${baseUrl}/api/group-cart`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
      })
    ).json();
    const gcView = await (await fetch(`${baseUrl}/api/group-cart/${gcRes.share_code}`)).json();
    assert.equal(gcView.cart.goal_warnings, undefined);
  });
});
