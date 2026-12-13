import { createHash, randomBytes } from 'node:crypto';
import type { Db } from '../db/pool.js';
import { AppError, notFound } from '../lib/errors.js';

export const ROLES = ['ADMIN', 'WAREHOUSE', 'STORE_DEVICE', 'CS', 'MARKETING'] as const;
export type Role = (typeof ROLES)[number];

export interface Client {
  name: string;
  role: Role;
  /** Kode toko; hanya terisi untuk STORE_DEVICE. */
  store: string | null;
}

// SHA-256 polos cukup di sini: key-nya 256 bit acak, jadi tidak ada yang bisa ditebak.
// (Berbeda dengan nomor HP, yang ruangnya kecil dan karena itu memakai HMAC.)
const hash = (key: string) => createHash('sha256').update(key).digest('hex');

/** Key aslinya hanya dikembalikan sekali ini; database hanya menyimpan hash-nya. */
export async function createApiKey(db: Db, input: { name: string; role: Role; store?: string }): Promise<string> {
  if ((input.role === 'STORE_DEVICE') !== (input.store !== undefined)) {
    throw new AppError(422, 'INVALID_KEY_SCOPE', 'STORE_DEVICE wajib terikat ke satu toko, role lain tidak boleh');
  }
  let locationId: number | null = null;
  if (input.store) {
    const { rows } = await db.query("SELECT id FROM locations WHERE code = $1 AND type = 'STORE'", [input.store]);
    if (!rows[0]) throw notFound(`Toko ${input.store}`);
    locationId = rows[0].id;
  }
  const key = `mgmi_${randomBytes(32).toString('base64url')}`;
  await db.query('INSERT INTO api_keys (name, key_hash, role, location_id) VALUES ($1, $2, $3, $4)', [
    input.name, hash(key), input.role, locationId,
  ]);
  return key;
}

export async function findClient(db: Db, key: string): Promise<Client | null> {
  const { rows } = await db.query(
    `SELECT k.name, k.role, l.code AS store FROM api_keys k LEFT JOIN locations l ON l.id = k.location_id
     WHERE k.key_hash = $1 AND k.revoked_at IS NULL`,
    [hash(key)],
  );
  return (rows[0] as Client | undefined) ?? null;
}
