import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, expect, inject } from 'vitest';
import { createPool, type Db } from '../src/db/pool.js';
import { seedMasterData, type Unit } from '../src/seed.js';
import { createOrder, payOrder } from '../src/services/orders.js';
import { syncPos, type PosTransaction } from '../src/services/pos.js';

export const OAT = 'FN-OAT-500';
export const PRO = 'FN-PRO-300';
export const BARCODE: Record<string, string> = { [OAT]: '8990000000017', [PRO]: '8990000000024' };
export const PRICE: Record<string, number> = { [OAT]: 285_000, [PRO]: 349_000 };

export const JAKARTA = { lat: -6.21, lng: 106.85 };
export const BANDUNG = { lat: -6.91, lng: 107.61 };
export const MEDAN = { lat: 3.6, lng: 98.67 };

const CONNECTIONS = 60;

/** Database bersih untuk tiap tes, dan audit stok otomatis setelahnya. */
export function useDatabase(): Db {
  const db = createPool(inject('databaseUrl'), CONNECTIONS);
  // Buka semua koneksi lebih dulu. Tanpa ini permintaan "bersamaan" pertama sebenarnya
  // antre menunggu koneksi dibuat, dan tes race tetap hijau walau lock-nya dihapus.
  beforeAll(async () => {
    const clients = await Promise.all(Array.from({ length: CONNECTIONS }, () => db.connect()));
    for (const client of clients) client.release();
  });
  beforeEach(async () => {
    const { rows } = await db.query(
      "SELECT string_agg(format('%I', tablename), ', ') AS tables FROM pg_tables WHERE schemaname = 'public'",
    );
    await db.query(`TRUNCATE ${rows[0].tables} RESTART IDENTITY CASCADE`);
    await seedMasterData(db);
  });
  // Invarian utama: apa pun skenarionya, proyeksi stok = serial fisik = ledger = reservasi.
  afterEach(async () => expect((await db.query('SELECT * FROM stock_drift')).rows).toEqual([]));
  afterAll(() => db.end());
  return db;
}

export async function stockOf(db: Db, sku: string, location: string) {
  const { rows } = await db.query(
    `SELECT s.on_hand AS "onHand", s.reserved, s.quarantine FROM stock_levels s
     JOIN products p ON p.id = s.product_id JOIN locations l ON l.id = s.location_id WHERE p.sku = $1 AND l.code = $2`,
    [sku, location],
  );
  return rows[0] as { onHand: number; reserved: number; quarantine: number };
}

export async function serialOf(db: Db, code: string) {
  const { rows } = await db.query('SELECT * FROM serials WHERE code = $1', [code]);
  return rows[0];
}

export const count = async (db: Db, from: string) =>
  (await db.query(`SELECT count(*)::int AS n FROM ${from}`)).rows[0].n as number;

export const order = (db: Db, lines: { sku: string; qty: number }[], key: string = randomUUID()) =>
  createOrder(db, key, { channel: 'D2C', customerRef: 'pelanggan-1', lines }).then((result) => result.response);

export async function paidOrder(db: Db, lines: { sku: string; qty: number }[]) {
  const created = await order(db, lines);
  return (await payOrder(db, created.id, { providerRef: randomUUID(), amountIdr: created.totalIdr, method: 'QRIS' })).order;
}

export const receipt = (units: Unit[], overrides: Partial<PosTransaction> = {}): PosTransaction => ({
  clientTxnId: randomUUID(),
  occurredAt: new Date().toISOString(),
  cashierRef: 'kasir-7',
  payment: { method: 'CASH' },
  items: units.map((unit) => ({ barcode: BARCODE[OAT]!, serial: unit.code, unitPriceIdr: PRICE[OAT]! })),
  ...overrides,
});

export const sync = (db: Db, ...transactions: PosTransaction[]) =>
  syncPos(db, 'STR-BDG', 'tablet-1', transactions).then((response) => response.results);

/** Toko kehilangan internet: heartbeat terakhirnya sudah basi. */
export const goOffline = (db: Db) =>
  db.query("UPDATE locations SET last_heartbeat_at = now() - interval '1 hour' WHERE code = 'STR-BDG'");
