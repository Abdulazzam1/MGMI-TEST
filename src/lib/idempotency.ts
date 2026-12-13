import type { Tx } from '../db/pool.js';
import { payloadHash } from './crypto.js';
import { AppError } from './errors.js';

/**
 * Menjalankan `work` tepat satu kali per (scope, key).
 *
 * Kunci disimpan dalam transaksi yang SAMA dengan efek bisnisnya, jadi tidak ada
 * celah "efek tersimpan tapi kunci belum" atau sebaliknya. Dua permintaan kembar
 * yang datang bersamaan diserialkan oleh PRIMARY KEY: yang kedua menunggu yang
 * pertama commit, lalu menerima jawaban yang sama. Bila transaksi gagal, kunci
 * ikut ter-rollback sehingga klien bebas mencoba lagi dengan kunci yang sama.
 */
export async function runIdempotent<T>(
  tx: Tx,
  scope: string,
  key: string,
  request: unknown,
  work: () => Promise<T>,
): Promise<{ replayed: boolean; response: T }> {
  const hash = payloadHash(request);
  const inserted = await tx.query(
    'INSERT INTO idempotency_keys (scope, key, request_hash) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING',
    [scope, key, hash],
  );
  if (inserted.rowCount === 0) {
    const { rows } = await tx.query('SELECT request_hash, response FROM idempotency_keys WHERE scope = $1 AND key = $2', [
      scope,
      key,
    ]);
    if (rows[0].request_hash !== hash) {
      throw new AppError(422, 'IDEMPOTENCY_KEY_REUSED', 'Idempotency-Key sudah dipakai untuk permintaan dengan isi berbeda');
    }
    return { replayed: true, response: rows[0].response as T };
  }
  const response = await work();
  await tx.query('UPDATE idempotency_keys SET response = $3 WHERE scope = $1 AND key = $2', [
    scope,
    key,
    JSON.stringify(response),
  ]);
  return { replayed: false, response };
}
