/**
 * Membuat API key baru dan mencetaknya satu kali:
 *   npm run create-key -- --role STORE_DEVICE --store STR-BDG --name tablet-kasir-1
 */
import { parseArgs } from 'node:util';
import { config } from './config.js';
import { createPool } from './db/pool.js';
import { createApiKey, ROLES, type Role } from './services/api-keys.js';

const { values } = parseArgs({
  options: { role: { type: 'string' }, store: { type: 'string' }, name: { type: 'string' } },
});
const role = ROLES.find((known): known is Role => known === values.role);

if (!config.databaseUrl || !role || !values.name) {
  console.error(`Butuh DATABASE_URL, --name, dan --role (${ROLES.join(' | ')}). STORE_DEVICE juga butuh --store.`);
  process.exitCode = 1;
} else {
  const db = createPool(config.databaseUrl);
  try {
    console.log(await createApiKey(db, { name: values.name, role, store: values.store }));
  } catch (error) {
    console.error((error as Error).message);
    process.exitCode = 1;
  } finally {
    await db.end();
  }
}
