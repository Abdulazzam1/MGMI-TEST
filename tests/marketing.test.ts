import { describe, expect, it } from 'vitest';
import { estimateSellOut, incrementalRoas, measureLift, scanRate } from '../src/domain/attribution.js';
import { supply, type Unit } from '../src/seed.js';
import { claimPoints } from '../src/services/loyalty.js';
import { attributionReport, issueVoucher, recordTouchpoint, redeemVoucher } from '../src/services/marketing.js';
import { verifyScan } from '../src/services/verification.js';
import { count, OAT, useDatabase } from './helpers.js';

const db = useDatabase();
const SLO = { lat: -7.57, lng: 110.82 };
const YOG = { lat: -7.8, lng: 110.37 };
const SMG = { lat: -6.97, lng: 110.42 };
const DAY = 24 * 60 * 60_000;

const click = (clickId: string, campaign = 'OAT-DES', region = 'SLO') =>
  recordTouchpoint(db, { clickId, campaign, creative: 'video-a', region });
async function voucher(clickId = 'klik-1', phone = '081234567890', at = new Date()) {
  await click(clickId);
  return issueVoucher(db, { clickId, phone, ...SLO }, at);
}
const redeem = (code: string, unit: Unit, deviceId = 'hp-ibu', at = new Date()) =>
  redeemVoucher(db, { voucher: code, qr: unit.qr, pin: unit.pin, deviceId, ...SLO }, at);

describe('voucher iklan: ditukar di kemasan, bukan di kasir', () => {
  it('voucher terikat ke klik iklan, menunjuk Indomaret terdekat, tanpa menyimpan nomor HP atau koordinat', async () => {
    expect(await click('klik-1')).toEqual({ clickId: 'klik-1', recorded: true });
    expect(await click('klik-1')).toEqual({ clickId: 'klik-1', recorded: false }); // halaman dimuat ulang
    const first = await issueVoucher(db, { clickId: 'klik-1', phone: '081234567890', ...YOG });
    const again = await issueVoucher(db, { clickId: 'klik-1', phone: '+62 812-3456-7890' });

    expect(first).toMatchObject({ code: expect.stringMatching(/^VC-/), region: 'YOG', nearestStore: 'Indomaret DC Semarang' });
    expect(again.code).toBe(first.code);
    const { rows } = await db.query('SELECT * FROM voucher_claims');
    expect(JSON.stringify(rows)).not.toMatch(/81234567890|110\.37/);
    await expect(issueVoucher(db, { clickId: 'tidak-ada', phone: '081234567890' })).rejects.toMatchObject({ status: 404 });
  });

  it('satu voucher untuk 10 unit berbeda, bersamaan: tepat satu penukaran', async () => {
    const units = await supply(db, OAT, 'IDM-SMG', 1, 30);
    // Tiga ronde: di ronde pertama satu koneksi yang sudah hangat bisa selesai sebelum
    // yang lain mulai, sehingga tidak ada yang benar-benar berebut.
    for (let round = 0; round < 3; round++) {
      const batch = units.slice(round * 10, round * 10 + 10);
      const { code } = await voucher(`klik-${round}`);
      // Sudah didaftarkan lebih dulu, jadi tidak antre di kunci stok: hanya kunci voucher yang menjaga.
      for (const [i, unit] of batch.entries()) await verifyScan(db, { qr: unit.qr, pin: unit.pin, deviceId: `hp-${i}` });
      const results = await Promise.all(batch.map((unit, i) => redeem(code, unit, `hp-${i}`)));

      expect(results.filter((result) => result.outcome === 'redeemed')).toHaveLength(1);
      expect(results.filter((result) => result.outcome === 'voucher_used')).toHaveLength(9);
      expect(await count(db, 'voucher_claims WHERE redeemed_at IS NOT NULL')).toBe(round + 1);
    }
  });

  it('satu unit untuk 10 voucher berbeda, bersamaan: tepat satu penukaran', async () => {
    const [unit] = await supply(db, OAT, 'IDM-SMG', 1, 1);
    const codes: string[] = [];
    for (let i = 0; i < 10; i++) codes.push((await voucher(`klik-${i}`, `0812000000${10 + i}`)).code);
    const results = await Promise.all(codes.map((code) => redeem(code, unit!)));

    expect(results.filter((result) => result.outcome === 'redeemed')).toHaveLength(1);
    expect(results.filter((result) => result.outcome === 'serial_used')).toHaveLength(9);
    await expect(db.query(
      `UPDATE voucher_claims v SET redeemed_at = now(), serial_id = u.serial_id, scan_id = u.scan_id
       FROM voucher_claims u WHERE u.redeemed_at IS NOT NULL AND v.redeemed_at IS NULL`,
    )).rejects.toMatchObject({ constraint: 'voucher_claims_serial_id_key' });
  });

  it('kiriman ulang dari pembeli yang sama dijawab sama, dan unitnya tetap bisa diklaim poinnya', async () => {
    const [unit] = await supply(db, OAT, 'IDM-SMG', 1, 1);
    const { code } = await voucher();
    expect((await redeem(code, unit!)).outcome).toBe('redeemed');
    expect((await redeem(code, unit!)).outcome).toBe('redeemed');
    expect(await claimPoints(db, { qr: unit!.qr, pin: unit!.pin, phone: '081234567890', deviceId: 'hp-ibu' }))
      .toMatchObject({ claim: 'pending' });
  });

  it('tanpa kode gosok yang benar voucher tetap utuh; voucher basi dan unit lama ditolak', async () => {
    const [unit, old, fresh] = await supply(db, OAT, 'IDM-SMG', 1, 3);
    const { code } = await voucher();
    const wrongPin = { ...unit!, pin: unit!.pin === '000000' ? '111111' : '000000' };
    expect((await redeem(code, wrongPin)).outcome).toBe('not_eligible');

    await verifyScan(db, { qr: old!.qr, pin: old!.pin, deviceId: 'hp-ibu' }, new Date(Date.now() - 30 * DAY));
    expect((await redeem(code, old!)).outcome).toBe('opened_before_voucher');

    const { code: stale } = await voucher('klik-2', '081234567890', new Date(Date.now() - 15 * DAY));
    expect((await redeem(stale, fresh!)).outcome).toBe('voucher_expired');
    expect((await redeem(code, unit!)).outcome).toBe('redeemed');
    await expect(redeem('VC-KARANGAN', fresh!)).rejects.toMatchObject({ status: 404 });
  });
});

describe('laporan atribusi', () => {
  it('menghitung voucher, tingkat scan, lift, dan iROAS dari data yang jawabannya diketahui', async () => {
    const units = await supply(db, OAT, 'IDM-SMG', 1, 30);
    let next = 0;
    const buy = async (where: object, at: string, n: number) => {
      for (let i = 0; i < n; i++) {
        const unit = units[next++]!;
        await verifyScan(db, { qr: unit.qr, pin: unit.pin, deviceId: `hp-${next}`, ...where }, new Date(`${at}:00+07:00`));
      }
    };
    // Baseline 1-7 Nov, kampanye 8-14 Nov. SLO diberi iklan, YOG pembandingnya.
    await buy(SLO, '2026-11-03T12:00', 4);
    await buy(YOG, '2026-11-03T12:00', 4);
    await buy(SLO, '2026-11-10T12:00', 8);
    await buy(YOG, '2026-11-10T12:00', 5);
    await buy(SMG, '2026-11-10T12:00', 2); // di luar eksperimen, tetapi ikut kalibrasi tingkat scan
    await buy(SLO, '2026-11-15T03:00', 1); // dini hari setelah periode: tidak boleh ikut terhitung
    // Dua unit SLO lagi lewat voucher, tepat di kedua ujung hari periode (WIB).
    for (const [i, at] of ['2026-11-08T00:00:00+07:00', '2026-11-14T23:59:59+07:00'].entries()) {
      const { code } = await voucher(`klik-${i}`, `08120000001${i}`, new Date('2026-11-07T20:00:00+07:00'));
      expect((await redeem(code, units[next++]!, `hp-v${i}`, new Date(at))).outcome).toBe('redeemed');
    }
    await db.query(`INSERT INTO dc_orders_weekly SELECT id, w::date, u FROM locations,
      (VALUES ('2026-10-26', 60), ('2026-11-09', 40), ('2026-11-16', 999)) AS v (w, u) WHERE code = 'IDM-SMG'`);
    await db.query("INSERT INTO ad_experiment_pairs VALUES ('OAT-DES', 'SLO', 'YOG')");
    await db.query(`INSERT INTO ad_spend_daily VALUES ('OAT-DES', 'SLO', '2026-11-08', 400000),
      ('OAT-DES', 'SLO', '2026-11-14', 600000), ('OAT-DES', 'SLO', '2026-11-15', 5000000), ('LAIN', 'SLO', '2026-11-10', 7000000)`);

    const report = await attributionReport(db, 'OAT-DES', '2026-11-08', '2026-11-14');

    // 25 scan pemilik sampai akhir periode ÷ 100 unit sell-in = 25%, jadi 1 scan mewakili 4 unit.
    expect(report.scanRates).toEqual([{ dc: 'IDM-SMG', ownerScans: 25, sellIn: 100, scanRate: 0.25 }]);
    expect(report.vouchers).toEqual([{ region: 'SLO', units: 2, spendIdr: 1_000_000, costPerUnitIdr: 500_000 }]);
    expect(report.sellOut).toEqual([
      { region: 'SLO', ownerScans: 10, baselineUnits: 16, periodUnits: 40 },
      { region: 'SMG', ownerScans: 2, baselineUnits: 0, periodUnits: 8 },
      { region: 'YOG', ownerScans: 5, baselineUnits: 16, periodUnits: 20 },
    ]);
    // SLO naik 24, YOG naik 4 tanpa iklan. Tambahan = 20 dari 20 yang diperkirakan = +100%.
    // iROAS = 20 × Rp90.000 ÷ Rp1.000.000 = 1,8.
    expect(report.experiment).toEqual({
      pairs: [{ treatment: 'SLO', control: 'YOG', incrementalUnits: 20, lift: 1 }],
      incrementalUnits: 20, lift: 1, spendIdr: 1_000_000, marginPerUnitIdr: 90_000, incrementalRoas: 1.8,
    });
  });

  it('data yang belum ada dijawab null, bukan nol yang menyesatkan', async () => {
    const report = await attributionReport(db, 'BELUM-ADA', '2026-11-08', '2026-11-14');
    expect(report.sellOut[0]).toMatchObject({ ownerScans: 0, baselineUnits: null, periodUnits: null });
    expect(report.experiment).toMatchObject({ pairs: [], incrementalUnits: null, lift: null, incrementalRoas: null });
  });

  it('kenaikan yang juga terjadi di rayon pembanding tidak diklaim sebagai hasil iklan', () => {
    const calibration = [{ dc: 'A', ownerScans: 50, sellIn: 100 }];
    const sellOut = estimateSellOut([
      { dc: 'A', region: 'X', baseline: 10, period: 15 }, { dc: 'A', region: 'Y', baseline: 10, period: 15 },
    ], calibration);
    const lift = measureLift([{ treatment: 'X', control: 'Y' }], sellOut);
    expect(lift).toMatchObject({ incrementalUnits: 0, lift: 0 });
    expect(incrementalRoas(lift.incrementalUnits, 90_000, 1_000_000)).toBe(0);
    // Satu pasangan tanpa data membatalkan totalnya; scan > sell-in berarti datanya belum lengkap.
    expect(measureLift([{ treatment: 'X', control: 'Y' }, { treatment: 'Z', control: 'W' }], sellOut).incrementalUnits).toBeNull();
    expect(scanRate({ dc: 'A', ownerScans: 120, sellIn: 100 })).toBe(1);
  });
});
