import type { Db } from './db/pool.js';
import { createApiKey, ROLES } from './services/api-keys.js';
import { produceBatch, receivePallet, shipCartons } from './services/serials.js';

const REGIONS: [code: string, name: string, lat: number, lng: number][] = [
  ['JKT', 'Jakarta', -6.21, 106.85], ['BDG', 'Bandung', -6.91, 107.61], ['SMG', 'Semarang', -6.97, 110.42],
  ['SLO', 'Surakarta', -7.57, 110.82], ['YOG', 'Yogyakarta', -7.8, 110.37], ['SBY', 'Surabaya', -7.26, 112.75],
  ['DPS', 'Denpasar', -8.65, 115.22], ['MDN', 'Medan', 3.6, 98.67], ['PMS', 'Pematangsiantar', 2.96, 99.07],
  ['PLM', 'Palembang', -2.99, 104.76], ['PKU', 'Pekanbaru', 0.51, 101.45], ['MKS', 'Makassar', -5.15, 119.43],
  ['BPN', 'Balikpapan', -1.24, 116.86],
];

// Harga dan margin hanya contoh, bukan data mGanik.
const PRODUCTS = [
  { sku: 'FN-OAT-500', barcode: '8990000000017', name: 'Functional Oat Drink 500 g', price: 285_000, margin: 90_000 },
  { sku: 'FN-PRO-300', barcode: '8990000000024', name: 'Plant Protein Blend 300 g', price: 349_000, margin: 110_000 },
];

interface LocationSeed {
  code: string; name: string; type: string; region: string;
  online?: boolean; priority?: number; visible?: boolean; territory?: string[];
}
const LOCATIONS: LocationSeed[] = [
  { code: 'WH-JKT', name: 'Gudang Pusat Jakarta', type: 'WAREHOUSE', region: 'JKT', online: true, priority: 10 },
  { code: 'HUB-SBY', name: 'Hub Surabaya', type: 'HUB', region: 'SBY', online: true, priority: 20 },
  { code: 'STR-BDG', name: 'OwnStore Bandung', type: 'STORE', region: 'BDG', online: true, priority: 50 },
  { code: 'DST-MDN', name: 'Distributor Medan', type: 'DISTRIBUTOR', region: 'MDN', visible: false, territory: ['MDN', 'PMS'] },
  { code: 'IDM-SMG', name: 'Indomaret DC Semarang', type: 'MODERN_TRADE', region: 'SMG', visible: false, territory: ['SMG', 'SLO', 'YOG'] },
];

/** Data induk saja, tanpa stok. Dipakai bersama oleh server, demo, dan tes. */
export async function seedMasterData(db: Db): Promise<void> {
  for (const region of REGIONS) await db.query('INSERT INTO regions (code, name, lat, lng) VALUES ($1, $2, $3, $4)', region);
  for (const p of PRODUCTS) {
    await db.query('INSERT INTO products (sku, barcode, name, price_idr, gross_margin_idr) VALUES ($1, $2, $3, $4, $5)', [
      p.sku, p.barcode, p.name, p.price, p.margin,
    ]);
  }
  for (const l of LOCATIONS) {
    const { rows } = await db.query(
      `INSERT INTO locations (code, name, type, region_code, sells_online, fulfillment_priority, sellout_visible, last_heartbeat_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, now()) RETURNING id`,
      [l.code, l.name, l.type, l.region, l.online ?? false, l.priority ?? 100, l.visible ?? true],
    );
    for (const region of l.territory ?? []) await db.query('INSERT INTO territories VALUES ($1, $2)', [rows[0].id, region]);
  }
}

/** Satu key acak per role, untuk dev, demo, dan tes. Tidak pernah dipanggil di production. */
export async function seedApiKeys(db: Db): Promise<Record<(typeof ROLES)[number], string>> {
  const keys = {} as Record<(typeof ROLES)[number], string>;
  for (const role of ROLES) {
    keys[role] = await createApiKey(db, { name: `contoh-${role}`, role, ...(role === 'STORE_DEVICE' && { store: 'STR-BDG' }) });
  }
  return keys;
}

export interface Unit {
  code: string;
  qr: string;
  pin: string;
}

let sequence = 0;

/** Satu pallet baru yang menempuh jalur resmi: produksi -> gudang pusat -> lokasi tujuan. */
export async function supply(
  db: Db,
  sku: string,
  destination: string,
  cartons: number,
  unitsPerCarton: number,
  expiresOn = '2028-01-31',
): Promise<Unit[]> {
  const batchNo = `B${Date.now().toString(36)}-${++sequence}`;
  const batch = await produceBatch(db, {
    batchNo, sku, producedOn: '2026-11-01', expiresOn, pallets: 1, cartonsPerPallet: cartons, unitsPerCarton,
  });
  const pallet = batch.pallets[0]!;
  await receivePallet(db, pallet.sscc, 'WH-JKT');
  if (destination !== 'WH-JKT') {
    await shipCartons(db, { shipmentNo: `SJ-${batchNo}`, from: 'WH-JKT', to: destination, palletSsccs: [pallet.sscc] });
  }
  return pallet.cartons.flatMap((carton) => carton.units);
}

/** Data contoh untuk dijelajahi manual. Mengembalikan beberapa label siap pakai. */
export async function seedDemoData(db: Db): Promise<Record<string, Unit>> {
  await seedMasterData(db);
  const samples: Record<string, Unit> = {};
  for (const { sku } of PRODUCTS) {
    samples[`${sku} @ WH-JKT`] = (await supply(db, sku, 'WH-JKT', 5, 12))[0]!;
    samples[`${sku} @ HUB-SBY`] = (await supply(db, sku, 'HUB-SBY', 2, 12))[0]!;
    samples[`${sku} @ STR-BDG`] = (await supply(db, sku, 'STR-BDG', 1, 12))[0]!;
    samples[`${sku} @ DST-MDN`] = (await supply(db, sku, 'DST-MDN', 4, 12))[0]!;
    samples[`${sku} @ IDM-SMG`] = (await supply(db, sku, 'IDM-SMG', 3, 12))[0]!;
  }
  await db.query('UPDATE stock_levels SET min_stock = 5');
  await db.query(`UPDATE stock_levels SET online_buffer = 2 WHERE location_id = (SELECT id FROM locations WHERE code = 'STR-BDG')`);
  return samples;
}
