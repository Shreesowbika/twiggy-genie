import { Router } from 'express';
import { requireAuth } from '../middleware/auth.js';
import { searchRestaurants, getRestaurantMenu } from '../services/catalogService.js';

export function createRestaurantsRouter(db) {
  const router = Router();
  const auth = requireAuth(db);

  router.get('/api/restaurants', auth, (req, res) => {
    const q = req.query;
    const filters = {
      city: q.city,
      cuisine: q.cuisine,
      query: q.query || q.q,
      veg_only: q.veg_only === 'true' || q.veg_only === '1',
      diet: q.diet,
      price_band: q.price_band ? Number(q.price_band) : undefined,
      max_price: q.max_price ? Number(q.max_price) : undefined,
      min_rating: q.min_rating ? Number(q.min_rating) : undefined,
      max_eta: q.max_eta ? Number(q.max_eta) : undefined,
      include_closed: q.include_closed === 'true' || q.include_closed === '1',
      limit: q.limit ? Number(q.limit) : 20,
    };

    const restaurants = searchRestaurants(db, req.user, filters);
    return res.json({ restaurants, count: restaurants.length });
  });

  router.get('/api/restaurants/:id/menu', auth, (req, res) => {
    const q = req.query;
    const filters = {
      safe_only: q.safe_only === 'true' || q.safe_only === '1',
      max_price: q.max_price ? Number(q.max_price) : undefined,
      min_spice: q.min_spice ? Number(q.min_spice) : undefined,
      max_spice: q.max_spice ? Number(q.max_spice) : undefined,
      query: q.query || q.q,
    };

    const result = getRestaurantMenu(db, req.user, req.params.id, filters);
    if (!result) {
      return res.status(404).json({ error: `Restaurant ${req.params.id} not found` });
    }
    return res.json(result);
  });

  return router;
}
