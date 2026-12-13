import { config } from './config.js';
import { startEmbeddedPostgres } from './db/embedded.js';
import { createPool, ensureSchema } from './db/pool.js';
import { createApp } from './http/app.js';
import { seedApiKeys, seedDemoData } from './seed.js';
import { activatePending } from './services/loyalty.js';
import { expireHolds, retryPaidOrders } from './services/orders.js';

const embedded = config.databaseUrl ? null : await startEmbeddedPostgres();
const db = createPool(config.databaseUrl || embedded!.url);

if ((await ensureSchema(db)) && process.env.NODE_ENV !== 'production') {
  const samples = await seedDemoData(db);
  console.log('Data contoh terpasang. Label untuk dicoba di POST /api/verify:');
  console.table(samples);
  console.log('API key contoh, header "Authorization: Bearer <key>". STORE_DEVICE terikat ke STR-BDG:');
  console.table(await seedApiKeys(db));
} else {
  console.log('Data contoh tidak dipasang. API key baru dibuat dengan: npm run create-key');
}

const server = createApp(db).listen(config.port, () => {
  console.log(`API siap di http://localhost:${config.port} (${embedded ? 'PostgreSQL bawaan, data sementara' : 'DATABASE_URL'})`);
});

let sweeping = false;
const sweeper = setInterval(async () => {
  if (sweeping) return;
  sweeping = true;
  try {
    await expireHolds(db);
    await retryPaidOrders(db);
    await activatePending(db);
  } catch (error) {
    console.error('Penyapu berkala gagal:', error);
  } finally {
    sweeping = false;
  }
}, 15_000);

let stopping = false;
const shutdown = async () => {
  if (stopping) return;
  stopping = true;
  clearInterval(sweeper);
  server.close();
  server.closeIdleConnections();
  await db.end();
  await embedded?.stop();
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
