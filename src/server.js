import { config } from './config.js';
import { getDb } from './db/connection.js';
import { seedDatabase } from './db/seed.js';
import { createApp } from './app.js';

const db = getDb();
const { cnt } = db.prepare('SELECT COUNT(*) AS cnt FROM restaurants').get();
if (cnt === 0) {
  const stats = seedDatabase(db);
  console.log('Auto-seeded database:', stats);
}

const app = createApp(db);
app.listen(config.port, config.host, () => {
  const displayHost = config.host === '0.0.0.0' ? 'localhost' : config.host;
  console.log(`Twiggy Genie server listening on http://${displayHost}:${config.port}`);
});
