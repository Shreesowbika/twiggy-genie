import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config.js';
import { normalizeAllergens } from '../utils/normalize.js';

/**
 * Seeds restaurants and dishes from data/twiggy_genie_v1 into the given SQLite db.
 * Preserves exact IDs (R001-R120, D0001-D3000) and normalizes allergen tags.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} [dataDir]
 * @returns {{ restaurants: number, dishes: number, openRestaurants: number, closedRestaurants: number }}
 */
export function seedDatabase(db, dataDir = path.join(config.rootDir, 'data', 'twiggy_genie_v1')) {
  const restaurantsPath = path.join(dataDir, 'restaurants.json');
  const dishesPath = path.join(dataDir, 'dishes.json');

  const restaurants = JSON.parse(fs.readFileSync(restaurantsPath, 'utf8'));
  const dishes = JSON.parse(fs.readFileSync(dishesPath, 'utf8'));

  const insertRestaurant = db.prepare(`
    INSERT INTO restaurants (id, name, city, cuisine, description, lat, lng, rating, open_hours, is_open, price_band)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      name = excluded.name,
      city = excluded.city,
      cuisine = excluded.cuisine,
      description = excluded.description,
      lat = excluded.lat,
      lng = excluded.lng,
      rating = excluded.rating,
      open_hours = excluded.open_hours,
      is_open = excluded.is_open,
      price_band = excluded.price_band
  `);

  const insertDish = db.prepare(`
    INSERT INTO dishes (id, restaurant_id, name, veg_type, jain_friendly, spice_level, allergens_json, price, prep_minutes, rating)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      restaurant_id = excluded.restaurant_id,
      name = excluded.name,
      veg_type = excluded.veg_type,
      jain_friendly = excluded.jain_friendly,
      spice_level = excluded.spice_level,
      allergens_json = excluded.allergens_json,
      price = excluded.price,
      prep_minutes = excluded.prep_minutes,
      rating = excluded.rating
  `);

  db.exec('BEGIN');
  try {
    for (const r of restaurants) {
      insertRestaurant.run(
        r.id,
        r.name,
        r.city,
        r.cuisine,
        r.description || '',
        Number(r.lat),
        Number(r.lng),
        Number(r.rating),
        r.open_hours || '10:00-23:00',
        r.is_open ? 1 : 0,
        Number(r.price_band || 2)
      );
    }

    for (const d of dishes) {
      const normalizedAllergens = normalizeAllergens(d.allergens || []);
      insertDish.run(
        d.id,
        d.restaurant_id,
        d.name,
        d.veg_type,
        d.jain_friendly ? 1 : 0,
        Number(d.spice_level || 2),
        JSON.stringify(normalizedAllergens),
        Number(d.price),
        Number(d.prep_minutes),
        Number(d.rating)
      );
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }

  const rCount = db.prepare('SELECT COUNT(*) AS cnt FROM restaurants').get().cnt;
  const openCount = db.prepare('SELECT COUNT(*) AS cnt FROM restaurants WHERE is_open = 1').get().cnt;
  const dCount = db.prepare('SELECT COUNT(*) AS cnt FROM dishes').get().cnt;

  return {
    restaurants: rCount,
    dishes: dCount,
    openRestaurants: openCount,
    closedRestaurants: rCount - openCount,
  };
}
