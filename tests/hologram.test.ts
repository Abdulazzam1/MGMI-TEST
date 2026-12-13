import { describe, expect, it } from 'vitest';
import { canTransitionSerial, SERIAL_STATUSES } from '../src/domain/serial-state.js';
import { supply, type Unit } from '../src/seed.js';
import { listAnomalies } from '../src/services/command-center.js';
import { fulfillOrder } from '../src/services/orders.js';
import { setQuarantine, shipCartons, traceSerial } from '../src/services/serials.js';
import { verifyScan } from '../src/services/verification.js';
import { BANDUNG, count, JAKARTA, MEDAN, OAT, paidOrder, receipt, serialOf, stockOf, sync, useDatabase } from './helpers.js';

const db = useDatabase();
const minutes = (n: number) => new Date(Date.now() + n * 60_000);
const scan = (unit: Unit, deviceId: string, where = {}, at = new Date(), pin?: string) =>
  verifyScan(db, { qr: unit.qr, deviceId, ...where, ...(pin && { pin }) }, at);

async function soldUnit(): Promise<Unit> {
  const [unit] = await supply(db, OAT, 'STR-BDG', 1, 1);
  await sync(db, receipt([unit!], { occurredAt: minutes(-60).toISOString() }));
  return unit!;
}

describe('state machine serial', () => {
  it('hanya 4 transisi maju dan 3 transisi retur yang sah, dan trigger database sepakat untuk ke-30 pasangan status', async () => {
    const [unit] = await supply(db, OAT, 'STR-BDG', 1, 1);
    const allowed: string[] = [];
    const tx = await db.connect();
    try {
      for (const from of SERIAL_STATUSES) {
        for (const to of SERIAL_STATUSES.filter((status) => status !== from)) {
          const setStatus = (status: string) =>
            tx.query(
              `UPDATE serials SET status = $2::serial_status,
                 sold_at = CASE WHEN $2::text IN ('sold', 'verified') THEN now() END,
                 verified_at = CASE WHEN $2::text = 'verified' THEN now() END WHERE code = $1`,
              [unit!.code, status],
            );
          // Status awal dipasang dengan trigger dimatikan, lalu transisinya dicoba lewat SQL mentah.
          await tx.query('BEGIN');
          await tx.query('ALTER TABLE serials DISABLE TRIGGER serials_transition_guard');
          await setStatus(from);
          await tx.query('ALTER TABLE serials ENABLE TRIGGER serials_transition_guard');
          const error = await setStatus(to).then(() => null, (reason: Error) => reason);
          await tx.query('ROLLBACK');

          if (error) expect(error.message).toMatch(/ILLEGAL_SERIAL_TRANSITION/);
          else allowed.push(`${from}->${to}`);
          expect(error === null, `${from}->${to}`).toBe(canTransitionSerial(from, to));
        }
      }
    } finally {
      tx.release();
    }
    expect(allowed).toEqual([
      'produced->in_warehouse', 'in_warehouse->distributed', 'distributed->sold',
      'sold->verified', 'sold->returned', 'verified->returned', 'returned->in_warehouse',
    ]);
  });

  it('riwayat satu unit lengkap dari pabrik sampai konsumen, termasuk karton dan pallet asalnya', async () => {
    const unit = await soldUnit();
    await scan(unit, 'hp-budi', BANDUNG, new Date(), unit.pin);

    const trace = await traceSerial(db, unit.code);

    expect(trace.history.map((event: { to: string }) => event.to)).toEqual([
      'produced',
      'in_warehouse',
      'distributed',
      'sold',
      'verified',
    ]);
    expect(trace).toMatchObject({
      status: 'verified',
      cartonSscc: expect.stringMatching(/^\d{18}$/),
      palletSscc: expect.stringMatching(/^\d{18}$/),
    });
  });

  it('karton yang isinya sudah dijanjikan atau terjual tidak bisa dikirim seolah masih utuh', async () => {
    const units = await supply(db, OAT, 'HUB-SBY', 1, 3);
    const { cartonSscc } = await traceSerial(db, units[0]!.code);
    const { id } = await paidOrder(db, [{ sku: OAT, qty: 1 }]);
    const ship = () =>
      shipCartons(db, { shipmentNo: 'SJ-1', from: 'HUB-SBY', to: 'STR-BDG', cartonSsccs: [cartonSscc] });

    await expect(ship()).rejects.toMatchObject({ code: 'STOCK_RESERVED' });
    await fulfillOrder(db, id);
    await expect(ship()).rejects.toMatchObject({ code: 'CARTON_NOT_INTACT' });
    expect(await stockOf(db, OAT, 'HUB-SBY')).toMatchObject({ onHand: 2 });
  });

  it('pindah dari hub ke toko tercatat tanpa mengubah status', async () => {
    const units = await supply(db, OAT, 'HUB-SBY', 1, 2);
    const { cartonSscc } = await traceSerial(db, units[0]!.code);
    await shipCartons(db, { shipmentNo: 'SJ-2', from: 'HUB-SBY', to: 'STR-BDG', cartonSsccs: [cartonSscc] });
    expect(await traceSerial(db, units[0]!.code)).toMatchObject({ status: 'distributed', lastLocation: 'STR-BDG' });
    expect(await stockOf(db, OAT, 'STR-BDG')).toMatchObject({ onHand: 2 });
  });
});

describe('verifikasi konsumen', () => {
  it('kode karangan, dan kode asli dengan tanda tangan palsu, dinyatakan palsu dan tetap tercatat', async () => {
    const [unit] = await supply(db, OAT, 'STR-BDG', 1, 1);
    for (const qr of ['MGN-PALSU0000000.0000000000000000', `${unit!.code}.0000000000000000`, 'acak']) {
      expect((await verifyScan(db, { qr, deviceId: 'hp', ...JAKARTA })).verdict).toBe('COUNTERFEIT');
    }
    expect(await count(db, "scans WHERE verdict = 'COUNTERFEIT' AND region_code = 'JKT'")).toBe(3);
  });

  it('QR saja membuktikan keaslian; kepemilikan butuh kode gosok di dalam segel', async () => {
    const unit = await soldUnit();
    const claim = (device: string) => scan(unit, device, {}, new Date(), unit.pin);

    expect(await scan(unit, 'hp-budi')).toMatchObject({ verdict: 'AUTHENTIC', ownership: 'pin_required', serial: { status: 'sold' } });
    expect(await claim('hp-budi')).toMatchObject({ verdict: 'AUTHENTIC', ownership: 'verified', serial: { status: 'verified' } });
    expect(await scan(unit, 'hp-budi')).toMatchObject({ verdict: 'AUTHENTIC', ownership: 'verified' });
    expect(await claim('hp-lain')).toMatchObject({ verdict: 'SUSPICIOUS', ownership: 'verified_by_other', signals: ['PIN_REUSED'] });
  });

  it('20 perangkat mengklaim PIN yang sama bersamaan: tepat satu menjadi pemilik', async () => {
    const unit = await soldUnit();
    const results = await Promise.all(
      Array.from({ length: 20 }, (_, i) => scan(unit, `hp-${i}`, {}, new Date(), unit.pin)),
    );
    expect(results.filter((result) => result.ownership === 'verified')).toHaveLength(1);
    expect(await count(db, "serial_events WHERE to_status = 'verified'")).toBe(1);
  });

  it('menebak PIN mengunci perangkat si penebak, bukan hak pembeli asli', async () => {
    const unit = await soldUnit();
    const guess = (device: string, pin: string) => scan(unit, device, {}, new Date(), pin);
    const wrong = unit.pin === '000000' ? '111111' : '000000';
    for (let i = 0; i < 5; i++) expect((await guess('hp-iseng', wrong)).ownership).toBe('pin_wrong');

    expect(await guess('hp-iseng', unit.pin)).toMatchObject({ ownership: 'pin_locked', signals: ['PIN_BRUTE_FORCE'] });
    expect((await serialOf(db, unit.code)).status).toBe('sold');
    expect((await guess('hp-pembeli', unit.pin)).ownership).toBe('verified');
  });

  it('menebak PIN dengan berganti-ganti perangkat tetap berhenti di 20 percobaan', async () => {
    const unit = await soldUnit();
    const wrong = unit.pin === '000000' ? '111111' : '000000';
    for (let i = 0; i < 20; i++) await scan(unit, `bot-${i}`, {}, new Date(), wrong);
    expect((await scan(unit, 'bot-21', {}, new Date(), unit.pin)).ownership).toBe('pin_locked');
  });

  it('scan unit yang belum keluar gudang, atau sedang dikarantina, memicu peringatan', async () => {
    const [inWarehouse] = await supply(db, OAT, 'WH-JKT', 1, 1);
    expect(await scan(inWarehouse!, 'hp')).toMatchObject({ verdict: 'SUSPICIOUS', signals: ['NOT_RELEASED'] });

    const [recalled] = await supply(db, OAT, 'IDM-SMG', 1, 1);
    await setQuarantine(db, [recalled!.code], true, 'recall');
    expect(await scan(recalled!, 'hp', {}, new Date(), recalled!.pin)).toMatchObject({
      verdict: 'SUSPICIOUS',
      ownership: 'unavailable',
    });
    expect((await serialOf(db, recalled!.code)).status).toBe('distributed');
  });

  it('kanal tanpa data penjualan: scan pemilik menjadi bukti sell-out dan mengurangi estimasi stok', async () => {
    const [unit] = await supply(db, OAT, 'IDM-SMG', 1, 4);
    await scan(unit!, 'hp-rak'); // scan di rak tanpa membuka segel tidak mengubah apa pun
    expect(await stockOf(db, OAT, 'IDM-SMG')).toMatchObject({ onHand: 4 });

    expect(await scan(unit!, 'hp-pembeli', {}, new Date(), unit!.pin)).toMatchObject({ ownership: 'verified' });
    expect(await stockOf(db, OAT, 'IDM-SMG')).toMatchObject({ onHand: 3 });
    expect(await serialOf(db, unit!.code)).toMatchObject({ status: 'verified', sold_channel: 'MODERN_TRADE' });
  });
});

describe('radar anti-fraud', () => {
  it('serial yang sama di Jakarta lalu Medan 10 menit kemudian dicurigai sebagai kloning', async () => {
    const unit = await soldUnit();
    expect((await scan(unit, 'hp-a', JAKARTA)).verdict).toBe('AUTHENTIC');

    expect(await scan(unit, 'hp-b', MEDAN, minutes(10))).toMatchObject({
      verdict: 'SUSPICIOUS',
      signals: ['IMPOSSIBLE_TRAVEL'],
    });

    const [anomaly] = await listAnomalies(db);
    expect(anomaly).toMatchObject({ type: 'IMPOSSIBLE_TRAVEL', severity: 'high', serial: unit.code });
    expect(anomaly.details.distanceKm).toBeGreaterThan(1300);
    expect(anomaly.details.speedKmh).toBeGreaterThan(900);
  });

  it('perjalanan yang wajar tidak menuduh konsumen', async () => {
    const unit = await soldUnit();
    await scan(unit, 'hp-a', JAKARTA);
    expect((await scan(unit, 'hp-a', BANDUNG, minutes(180)))).toMatchObject({ signals: [] }); // 3 jam lewat tol
    expect((await scan(unit, 'hp-a', MEDAN, minutes(180 + 360)))).toMatchObject({ signals: [] }); // terbang
    expect((await scan(unit, 'hp-a'))).toMatchObject({ signals: [] }); // izin lokasi ditolak
  });

  it('dua scan serentak dari kota berbeda tetap tertangkap (tidak lolos karena race)', async () => {
    for (let round = 0; round < 5; round++) {
      const unit = await soldUnit();
      const at = new Date();
      const results = await Promise.all([scan(unit, 'hp-a', JAKARTA, at), scan(unit, 'hp-b', MEDAN, at)]);
      expect(results.filter((result) => result.verdict === 'SUSPICIOUS')).toHaveLength(1);
    }
  });

  it('pembeli asli tetap bisa verifikasi walau QR-nya sudah dikloning orang lain', async () => {
    const unit = await soldUnit();
    await scan(unit, 'kloning-1', JAKARTA);
    await scan(unit, 'kloning-2', MEDAN, minutes(5));
    // Tetap waspada setelah jendela waktu lewat, selama tiketnya belum ditutup.
    expect((await scan(unit, 'kloning-3', MEDAN, minutes(60 * 24 * 10))).verdict).toBe('SUSPICIOUS');

    const owner = await scan(unit, 'pembeli-asli', BANDUNG, minutes(20), unit.pin);
    expect(owner).toMatchObject({ verdict: 'AUTHENTIC', ownership: 'verified' });
    expect(await count(db, "anomalies WHERE type = 'IMPOSSIBLE_TRAVEL' AND status = 'open'")).toBe(1);
  });

  it('QR yang dicetak massal tertangkap dari banyaknya perangkat, walau semuanya sekota', async () => {
    const unit = await soldUnit();
    let last;
    for (let i = 0; i < 6; i++) last = await scan(unit, `hp-${i}`, JAKARTA);
    expect(last).toMatchObject({ verdict: 'SUSPICIOUS', signals: ['MANY_DEVICES'] });
  });
});
