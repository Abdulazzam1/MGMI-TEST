import type { TestProject } from 'vitest/node';
import { startEmbeddedPostgres } from '../src/db/embedded.js';
import { createPool, ensureSchema } from '../src/db/pool.js';

declare module 'vitest' {
  export interface ProvidedContext {
    databaseUrl: string;
  }
}

/** TEST_DATABASE_URL harus database khusus tes: isinya dikosongkan sebelum tiap tes. */
export default async function setup(project: TestProject) {
  const embedded = process.env.TEST_DATABASE_URL ? null : await startEmbeddedPostgres();
  const url = process.env.TEST_DATABASE_URL ?? embedded!.url;
  const db = createPool(url);
  await ensureSchema(db);
  await db.end();
  project.provide('databaseUrl', url);
  return () => embedded?.stop();
}
