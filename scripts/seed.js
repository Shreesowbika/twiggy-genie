import { getDb, closeDb } from '../src/db/connection.js';
import { seedDatabase } from '../src/db/seed.js';

try {
  const db = getDb();
  const stats = seedDatabase(db);
  console.log('Seed complete:', JSON.stringify(stats, null, 2));
} finally {
  closeDb();
}
