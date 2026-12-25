import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { getDb } from '../src/db/connection.js';
import { createApp } from '../src/app.js';

describe('Authentication, Profiles & Eval Token (M1)', () => {
  let db;
  let server;
  let baseUrl;

  before(async () => {
    db = getDb(':memory:');
    const app = createApp(db);
    await new Promise((resolve) => {
      server = app.listen(0, '127.0.0.1', () => {
        const addr = server.address();
        baseUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });
  });

  after(async () => {
    await new Promise((resolve) => server.close(resolve));
    db.close();
  });

  it('supports signup, login, and profile read/update with bearer token', async () => {
    const signupRes = await fetch(`${baseUrl}/api/auth/signup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'asha@example.com',
        password: 'password123',
        name: 'Asha',
        city: 'Mumbai',
        diet: 'vegetarian',
        allergens: ['peanuts'],
        default_budget: 600,
      }),
    });
    assert.equal(signupRes.status, 201);
    const signupData = await signupRes.json();
    assert.ok(signupData.token);
    assert.equal(signupData.user.diet, 'veg');
    assert.deepEqual(signupData.user.allergens, ['peanut']);

    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'asha@example.com', password: 'password123' }),
    });
    assert.equal(loginRes.status, 200);
    const loginData = await loginRes.json();
    assert.ok(loginData.token);

    const profileRes = await fetch(`${baseUrl}/api/profile`, {
      headers: { Authorization: `Bearer ${loginData.token}` },
    });
    assert.equal(profileRes.status, 200);
    const profileData = await profileRes.json();
    assert.equal(profileData.user.city, 'Mumbai');

    const updateRes = await fetch(`${baseUrl}/api/profile`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${loginData.token}`,
      },
      body: JSON.stringify({ diet: 'jain', allergens: ['dairy'], default_budget: 450 }),
    });
    assert.equal(updateRes.status, 200);
    const updated = await updateRes.json();
    assert.equal(updated.user.diet, 'jain');
    assert.deepEqual(updated.user.allergens, ['dairy']);
    assert.equal(updated.user.default_budget, 450);
  });

  it('rejects unauthenticated profile access', async () => {
    const res = await fetch(`${baseUrl}/api/profile`);
    assert.equal(res.status, 401);
  });

  it('implements POST /api/eval/token with exact contract', async () => {
    const res = await fetch(`${baseUrl}/api/eval/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        diet: 'eggetarian',
        allergens: ['peanuts', 'shellfish'],
        city: 'Bengaluru',
        budget: 500,
      }),
    });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.ok(data.token);

    // Verify token works against /api/profile
    const profRes = await fetch(`${baseUrl}/api/profile`, {
      headers: { Authorization: `Bearer ${data.token}` },
    });
    assert.equal(profRes.status, 200);
    const prof = await profRes.json();
    assert.equal(prof.user.diet, 'eggetarian');
    assert.deepEqual(prof.user.allergens, ['peanut', 'shellfish']);
    assert.equal(prof.user.city, 'Bengaluru');
    assert.equal(prof.user.default_budget, 500);
  });

  it('rejects invalid diet in POST /api/eval/token', async () => {
    const res = await fetch(`${baseUrl}/api/eval/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        diet: 'keto',
        allergens: [],
        city: 'Delhi',
        budget: 400,
      }),
    });
    assert.equal(res.status, 400);
  });
});
