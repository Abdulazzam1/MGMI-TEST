import { describe, expect, it } from 'vitest';
import { supply } from '../src/seed.js';
import { diversionReport, stockOverview } from '../src/services/command-center.js';
import { verifyScan } from '../src/services/verification.js';
import { JAKARTA, MEDAN, OAT, receipt, sync, useDatabase } from './helpers.js';

const db = useDatabase();

describe('ketahanan stok (Days of Inventory)', () => {
  it('menghitung laju jual dari ledger dan memberi status peringatan', async () => {
    const units = await supply(db, OAT, 'STR-BDG', 1, 40);
    // Anggap toko sudah beroperasi 10 hari dan menjual 20 unit = 2 per hari. Baris ledger
    // bernilai nol ini hanya memundurkan umur datanya.
    await db.query(
      `INSERT INTO stock_ledger (product_id, location_id, reason, ref_type, ref_id, occurred_at)
       SELECT product_id, location_id, 'TRANSFER_IN', 'test', 'awal', now() - interval '9 days 12 hours' FROM stock_levels`,
    );
    await sync(db, ...units.slice(0, 20).map((unit) => receipt([unit])));

    const store = async () => (await stockOverview(db)).rows.find((row) => row.location === 'STR-BDG');
    expect(await store()).toMatchObject({ atp: 20, dailySales: 2, daysOfInventory: 10, status: 'LOW' });

    await db.query('UPDATE stock_levels SET min_stock = 25');
    expect(await store()).toMatchObject({ status: 'CRITICAL' });
  });

  it('lokasi tanpa penjualan tidak menampilkan angka ketahanan palsu', async () => {
    await supply(db, OAT, 'WH-JKT', 1, 5);
    expect((await stockOverview(db)).rows).toMatchObject([{ location: 'WH-JKT', daysOfInventory: null, status: 'OK' }]);
  });
});

describe('radar diversi distributor', () => {
  it('membedakan pembeli yang bepergian dari karton yang dialihkan, dan menunjuk surat jalannya', async () => {
    const units = await supply(db, OAT, 'DST-MDN', 2, 4); // karton A: unit 0-3, karton B: unit 4-7
    const scan = (index: number, where: object) =>
      verifyScan(db, { qr: units[index]!.qr, deviceId: `hp-${index}`, ...where });

    for (const index of [5, 6, 7]) await scan(index, MEDAN);
    await scan(4, JAKARTA); // satu unit: mungkin oleh-oleh
    expect(await diversionReport(db)).toMatchObject([
      { distributor: 'DST-MDN', unitsScanned: 4, unitsOutside: 1, leakageRate: 0.25, confidence: 'weak', cartonClusters: [] },
    ]);

    let consumerView;
    for (const index of [0, 1, 2]) consumerView = await scan(index, JAKARTA);
    expect(await diversionReport(db)).toMatchObject([
      {
        confidence: 'strong',
        cartonClusters: [
          {
            units: 3,
            region: 'JKT',
            shipment: expect.stringMatching(/^SJ-/),
            carton: expect.stringMatching(/^\d{18}$/),
          },
        ],
      },
    ]);
    // Konsumen tidak melihat urusan internal ini: produknya memang asli.
    expect(consumerView).toMatchObject({ verdict: 'AUTHENTIC', signals: [] });
  });
});
