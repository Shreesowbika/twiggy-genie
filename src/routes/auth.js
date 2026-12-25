import crypto from 'node:crypto';
import { Router } from 'express';
import { z } from 'zod';
import {
  hashPassword,
  verifyPassword,
  signToken,
  getCityCoords,
  formatUserRow,
} from '../utils/auth.js';
import { normalizeAllergens, normalizeDiet } from '../utils/normalize.js';
import { requireAuth } from '../middleware/auth.js';

const signupSchema = z.object({
  email: z.string().email(),
  password: z.string().min(6),
  name: z.string().min(1).max(100).optional(),
  city: z.string().min(1).max(60).optional(),
  address: z.string().min(1).max(250).optional(),
  lat: z.number().optional(),
  lng: z.number().optional(),
  diet: z.string().optional(),
  allergens: z.array(z.string()).optional(),
  default_budget: z.number().positive().optional(),
});

const loginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1),
});

const profileUpdateSchema = z.object({
  name: z.string().min(1).max(100).optional(),
  city: z.string().min(1).max(60).optional(),
  address: z.string().min(1).max(250).optional(),
  lat: z.number().optional(),
  lng: z.number().optional(),
  diet: z.string().optional(),
  allergens: z.array(z.string()).optional(),
  default_budget: z.number().positive().optional(),
});

const evalTokenSchema = z.object({
  diet: z.enum(['veg', 'jain', 'eggetarian', 'nonveg']),
  allergens: z.array(z.string()).default([]),
  city: z.string().min(1),
  budget: z.number().positive().default(500),
});

export function createAuthRouter(db) {
  const router = Router();
  const auth = requireAuth(db);

  router.post('/api/auth/signup', (req, res) => {
    const parsed = signupSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'Invalid signup payload', details: parsed.error.flatten() });
    }
    const data = parsed.data;
    const email = data.email.trim().toLowerCase();

    const existing = db.prepare('SELECT id FROM users WHERE email = ?').get(email);
    if (existing) {
      return res.status(409).json({ error: 'Email already registered' });
    }

    const id = `U_${crypto.randomUUID()}`;
    const city = data.city || 'Bengaluru';
    const coords = getCityCoords(city);
    const diet = normalizeDiet(data.diet || 'veg');
    const allergens = normalizeAllergens(data.allergens || []);
    const passwordHash = hashPassword(data.password);

    db.prepare(`
      INSERT INTO users (id, email, password_hash, name, city, address, lat, lng, diet, allergens_json, default_budget, is_eval_user)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)
    `).run(
      id,
      email,
      passwordHash,
      data.name || email.split('@')[0],
      city,
      data.address || `Central ${city}`,
      data.lat ?? coords.lat,
      data.lng ?? coords.lng,
      diet,
      JSON.stringify(allergens),
      data.default_budget ?? 500
    );

    const userRow = db.prepare('SELECT * FROM users WHERE id = ?').get(id);
    const token = signToken({ sub: id, email });
    return res.status(201).json({ token, user: formatUserRow(userRow) });
  });

  router.post('/api/auth/login', (req, res) => {
    const parsed = loginSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'Invalid login payload' });
    }
    const email = parsed.data.email.trim().toLowerCase();
    const userRow = db.prepare('SELECT * FROM users WHERE email = ?').get(email);
    if (!userRow || !verifyPassword(parsed.data.password, userRow.password_hash)) {
      return res.status(401).json({ error: 'Invalid email or password' });
    }

    const token = signToken({ sub: userRow.id, email: userRow.email });
    return res.json({ token, user: formatUserRow(userRow) });
  });

  router.get('/api/profile', auth, (req, res) => {
    return res.json({ user: req.user });
  });

  router.put('/api/profile', auth, (req, res) => {
    const parsed = profileUpdateSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'Invalid profile update payload', details: parsed.error.flatten() });
    }
    const data = parsed.data;
    const nextCity = data.city ?? req.user.city;
    const cityChanged = data.city && data.city.toLowerCase() !== req.user.city.toLowerCase();
    const coords = cityChanged && data.lat === undefined ? getCityCoords(nextCity) : { lat: req.user.lat, lng: req.user.lng };

    const nextName = data.name ?? req.user.name;
    const nextAddress = data.address ?? (cityChanged ? `Central ${nextCity}` : req.user.address);
    const nextLat = data.lat ?? coords.lat;
    const nextLng = data.lng ?? coords.lng;
    const nextDiet = data.diet !== undefined ? normalizeDiet(data.diet) : req.user.diet;
    const nextAllergens = data.allergens !== undefined ? normalizeAllergens(data.allergens) : req.user.allergens;
    const nextBudget = data.default_budget ?? req.user.default_budget;

    db.prepare(`
      UPDATE users
      SET name = ?, city = ?, address = ?, lat = ?, lng = ?, diet = ?, allergens_json = ?, default_budget = ?
      WHERE id = ?
    `).run(
      nextName,
      nextCity,
      nextAddress,
      nextLat,
      nextLng,
      nextDiet,
      JSON.stringify(nextAllergens),
      nextBudget,
      req.user.id
    );

    const updated = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
    return res.json({ user: formatUserRow(updated) });
  });

  // Exact evaluation-token contract required by Section 8 of the brief
  router.post('/api/eval/token', (req, res) => {
    const parsed = evalTokenSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'Invalid eval token request', details: parsed.error.flatten() });
    }
    const { diet, allergens, city, budget } = parsed.data;
    const id = `U_eval_${crypto.randomUUID()}`;
    const email = `${id.toLowerCase()}@eval.twiggy.local`;
    const coords = getCityCoords(city);
    const normalizedAllergens = normalizeAllergens(allergens);

    db.prepare(`
      INSERT INTO users (id, email, password_hash, name, city, address, lat, lng, diet, allergens_json, default_budget, is_eval_user)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
    `).run(
      id,
      email,
      hashPassword(crypto.randomBytes(16).toString('hex')),
      'Eval User',
      city,
      `Central ${city}`,
      coords.lat,
      coords.lng,
      diet,
      JSON.stringify(normalizedAllergens),
      budget
    );

    const token = signToken({ sub: id, email, is_eval: true });
    return res.status(200).json({ token });
  });

  return router;
}
