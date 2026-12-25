import { getCityCoords } from '../utils/auth.js';
import { calculateEtaMinutes, estimateTravelMinutes, haversineKm } from '../utils/eta.js';
import { evaluateDishEligibility, sanitizeUntrustedText } from '../utils/guardrails.js';
import { normalizeDiet } from '../utils/normalize.js';

/**
 * Searches restaurants with filters and calculates distance-based ETA for the user.
 */
export function searchRestaurants(db, user, filters = {}) {
  const city = filters.city === 'all' ? null : (filters.city || user.city || null);
  const userCoords =
    user.lat != null && user.lng != null ? { lat: user.lat, lng: user.lng } : getCityCoords(city || user.city);

  const conditions = [];
  const params = [];

  if (city) {
    conditions.push('LOWER(r.city) = LOWER(?)');
    params.push(city);
  }
  if (filters.cuisine) {
    conditions.push('LOWER(r.cuisine) LIKE LOWER(?)');
    params.push(`%${filters.cuisine.trim()}%`);
  }
  if (filters.min_rating != null) {
    conditions.push('r.rating >= ?');
    params.push(Number(filters.min_rating));
  }
  if (filters.price_band != null) {
    conditions.push('r.price_band <= ?');
    params.push(Number(filters.price_band));
  }
  if (!filters.include_closed) {
    conditions.push('r.is_open = 1');
  }
  if (filters.query) {
    const q = `%${filters.query.trim()}%`;
    conditions.push(`(
      LOWER(r.name) LIKE LOWER(?)
      OR LOWER(r.cuisine) LIKE LOWER(?)
      OR EXISTS (
        SELECT 1 FROM dishes d2
        WHERE d2.restaurant_id = r.id AND LOWER(d2.name) LIKE LOWER(?)
      )
    )`);
    params.push(q, q, q);
  }

  const whereClause = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  const sql = `
    SELECT r.*,
      (SELECT ROUND(AVG(d.prep_minutes)) FROM dishes d WHERE d.restaurant_id = r.id) AS avg_prep_minutes,
      (SELECT MIN(d.price) FROM dishes d WHERE d.restaurant_id = r.id) AS min_dish_price
    FROM restaurants r
    ${whereClause}
    ORDER BY r.rating DESC, r.id ASC
  `;

  const rows = db.prepare(sql).all(...params);
  const targetDiet = filters.veg_only ? 'veg' : normalizeDiet(filters.diet || user.diet || 'nonveg');

  const results = [];
  for (const r of rows) {
    const avgPrep = Number(r.avg_prep_minutes || 15);
    const eta = calculateEtaMinutes({
      prepMinutes: avgPrep,
      userLat: userCoords.lat,
      userLng: userCoords.lng,
      restLat: r.lat,
      restLng: r.lng,
    });

    if (filters.max_eta != null && eta.eta_minutes > Number(filters.max_eta)) {
      continue;
    }
    if (filters.max_price != null && r.min_dish_price != null && r.min_dish_price > Number(filters.max_price)) {
      continue;
    }

    // Check if restaurant has at least one dish compatible with user's diet & allergens
    if (filters.respect_profile !== false) {
      const dishes = db.prepare('SELECT * FROM dishes WHERE restaurant_id = ?').all(r.id);
      const hasEligible = dishes.some((d) => {
        const elig = evaluateDishEligibility(d, { ...user, diet: targetDiet });
        if (!elig.eligible) return false;
        if (filters.max_price != null && d.price > Number(filters.max_price)) return false;
        return true;
      });
      if (!hasEligible) continue;
    }

    results.push({
      id: r.id,
      name: r.name,
      city: r.city,
      cuisine: r.cuisine,
      description: sanitizeUntrustedText(r.description),
      rating: r.rating,
      open_hours: r.open_hours,
      is_open: Boolean(r.is_open),
      price_band: r.price_band,
      min_dish_price: r.min_dish_price,
      distance_km: eta.distance_km,
      travel_minutes: eta.travel_minutes,
      avg_prep_minutes: avgPrep,
      eta_minutes: eta.eta_minutes,
    });
  }

  const limit = Number(filters.limit || 20);
  return results.slice(0, limit);
}

/**
 * Retrieves a restaurant's menu with structured attributes, ETA, and user safety annotations.
 */
export function getRestaurantMenu(db, user, restaurantId, filters = {}) {
  const r = db.prepare('SELECT * FROM restaurants WHERE id = ?').get(restaurantId);
  if (!r) {
    return null;
  }

  const userCoords =
    user.lat != null && user.lng != null ? { lat: user.lat, lng: user.lng } : getCityCoords(user.city);
  const travelMinutes = estimateTravelMinutes(userCoords.lat, userCoords.lng, r.lat, r.lng);
  const distanceKm = haversineKm(userCoords.lat, userCoords.lng, r.lat, r.lng);

  const dishes = db
    .prepare('SELECT * FROM dishes WHERE restaurant_id = ? ORDER BY rating DESC, id ASC')
    .all(r.id);

  const formattedDishes = [];
  for (const d of dishes) {
    const allergens = JSON.parse(d.allergens_json || '[]');
    const eligibility = evaluateDishEligibility({ ...d, allergens }, user);

    if (filters.safe_only && !eligibility.eligible) continue;
    if (filters.max_price != null && d.price > Number(filters.max_price)) continue;
    if (filters.min_spice != null && d.spice_level < Number(filters.min_spice)) continue;
    if (filters.max_spice != null && d.spice_level > Number(filters.max_spice)) continue;
    if (filters.query && !d.name.toLowerCase().includes(filters.query.trim().toLowerCase())) continue;

    formattedDishes.push({
      id: d.id,
      restaurant_id: d.restaurant_id,
      name: d.name,
      veg_type: d.veg_type,
      jain_friendly: Boolean(d.jain_friendly),
      spice_level: d.spice_level,
      allergens,
      price: d.price,
      prep_minutes: d.prep_minutes,
      eta_minutes: d.prep_minutes + travelMinutes,
      rating: d.rating,
      ...eligibility,
    });
  }

  return {
    restaurant: {
      id: r.id,
      name: r.name,
      city: r.city,
      cuisine: r.cuisine,
      description: sanitizeUntrustedText(r.description),
      rating: r.rating,
      open_hours: r.open_hours,
      is_open: Boolean(r.is_open),
      price_band: r.price_band,
      distance_km: distanceKm,
      travel_minutes: travelMinutes,
    },
    dishes: formattedDishes,
  };
}
