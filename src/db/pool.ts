import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import pg from 'pg';
import { RetryableError } from '../lib/errors.js';

// bigint (id, rupiah) aman sebagai number sampai 9 kuadriliun.
pg.types.setTypeParser(pg.types.builtins.INT8, Number);
// DATE sebagai string "YYYY-MM-DD", supaya tidak bergeser oleh zona waktu.
pg.types.setTypeParser(pg.types.builtins.DATE, (value) => value);

export type Db = pg.Pool;
export type Tx = pg.PoolClient;

export function createPool(connectionString: string, max = 20): Db {
  const pool = new pg.Pool({ connectionString, max });
  pool.on('error', (error) => console.error('Koneksi database terputus:', error.message));
  return pool;
}

const RETRYABLE_SQLSTATES = new Set([
  '40001', // serialization_failure
  '40P01', // deadlock_detected
]);

const isRetryable = (error: unknown): boolean =>
  error instanceof RetryableError || RETRYABLE_SQLSTATES.has((error as { code?: string })?.code ?? '');

/**
 * Satu-satunya pintu untuk menulis data. READ COMMITTED + row lock eksplisit;
 * deadlock dan konflik sementara diulang otomatis dengan jeda acak.
 */
export async function withTransaction<T>(db: Db, work: (tx: Tx) => Promise<T>, maxAttempts = 5): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    const tx = await db.connect();
    let broken: Error | undefined;
    try {
      await tx.query('BEGIN');
      // Lebih baik gagal cepat (503) daripada kasir/checkout menggantung.
      await tx.query("SET LOCAL lock_timeout = '10s'");
      const result = await work(tx);
      await tx.query('COMMIT');
      return result;
    } catch (error) {
      await tx.query('ROLLBACK').catch((rollbackError: Error) => (broken = rollbackError));
      if (!isRetryable(error) || attempt >= maxAttempts) throw error;
    } finally {
      tx.release(broken);
    }
    await new Promise((resolve) => setTimeout(resolve, 2 ** attempt * 5 + Math.random() * 20));
  }
}

/** Memasang skema bila database masih kosong. Mengembalikan true jika baru dipasang. */
export async function ensureSchema(db: Db): Promise<boolean> {
  return withTransaction(db, async (tx) => {
    await tx.query('SELECT pg_advisory_xact_lock(7361)'); // dua instance API yang start bersamaan
    const { rows } = await tx.query("SELECT to_regclass('public.serials') AS existing");
    if (rows[0].existing) return false;
    await tx.query(await readFile(join(process.cwd(), 'db', 'schema.sql'), 'utf8'));
    return true;
  });
}
