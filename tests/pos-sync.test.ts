import { describe, expect, it } from 'vitest';
import { supply } from '../src/seed.js';
import { listCases } from '../src/services/command-center.js';
import { getAvailability, getOrder } from '../src/services/orders.js';
import { heartbeat, offlineSnapshot, syncPos, validateUnit } from '../src/services/pos.js';
import { setQuarantine } from '../src/services/serials.js';
import { verifyScan } from '../src/services/verification.js';
import {
  BARCODE,
  count,
  goOffline,
  OAT,
  order,
  paidOrder,
  PRICE,
  PRO,
  receipt,
  serialOf,
  stockOf,
  sync,
  useDatabase,
} from './helpers.js';

const db = useDatabase();
const minutesAgo = (n: number) => new Date(Date.now() - n * 60_000).toISOString();

describe('idempotensi sync offline', () => {
  it('mencatat penjualan, memotong stok, dan menandai unit terjual pada jam kejadian sebenarnya', async () => {
    const units = await supply(db, OAT, 'STR-BDG', 1, 5);
    const occurredAt = minutesAgo(90);

    expect(await sync(db, receipt(units.slice(0, 2), { occurredAt }))).toMatchObject([
      { status: 'applied', unitsSold: 2, issues: [] },
    ]);

    expect(await stockOf(db, OAT, 'STR-BDG')).toMatchObject({ onHand: 3 });
    const serial = await serialOf(db, units[0]!.code);
    expect(serial).toMatchObject({ status: 'sold', sold_channel: 'POS' });
    expect(serial.sold_at.toISOString()).toBe(occurredAt);
  });

  it('jawaban server hilang di jalan lalu dikirim ulang: stok dan uang tidak terhitung dua kali', async () => {
    const units = await supply(db, OAT, 'STR-BDG', 1, 5);
    const sale = receipt(units.slice(0, 2), { payment: { method: 'QRIS', providerRef: 'QR-77' } });

    await sync(db, sale);
    for (let retry = 0; retry < 3; retry++) {
      expect(await sync(db, sale)).toMatchObject([{ status: 'duplicate', unitsSold: 2 }]);
    }

    expect(await stockOf(db, OAT, 'STR-BDG')).toMatchObject({ onHand: 3 });
    const { rows } = await db.query('SELECT count(*)::int AS n, sum(amount_idr)::int AS total FROM payments');
    expect(rows[0]).toEqual({ n: 1, total: 2 * PRICE[OAT]! });
  });

  it('antrean yang sama dikirim 15 kali bersamaan tetap diproses tepat satu kali', async () => {
    const units = await supply(db, OAT, 'STR-BDG', 1, 10);
    const queue = units.slice(0, 6).map((unit) => receipt([unit]));

    const responses = (await Promise.all(Array.from({ length: 15 }, () => sync(db, ...queue)))).flat();

    expect(responses.filter((result) => result.status === 'applied')).toHaveLength(6);
    expect(responses.filter((result) => result.status === 'duplicate')).toHaveLength(84);
    expect(await stockOf(db, OAT, 'STR-BDG')).toMatchObject({ onHand: 4 });
    expect(await count(db, 'payments')).toBe(6);
  });

  it('ID transaksi sama dengan isi berbeda tidak diproses, tetapi dilaporkan', async () => {
    const [a, b] = await supply(db, OAT, 'STR-BDG', 1, 2);
    const sale = receipt([a!]);
    await sync(db, sale);
    expect(await sync(db, receipt([b!], { clientTxnId: sale.clientTxnId }))).toMatchObject([
      { status: 'needs_review', issues: [{ type: 'TXN_PAYLOAD_CHANGED' }] },
    ]);
    expect(await stockOf(db, OAT, 'STR-BDG')).toMatchObject({ onHand: 1 });
  });

  it('kasir mengetik ulang struk dengan ID baru: serial mencegah potong stok ganda, referensi QRIS mencegah uang ganda', async () => {
    const [unit] = await supply(db, OAT, 'STR-BDG', 1, 2);
    const payment = { method: 'QRIS', providerRef: 'QR-88' };
    await sync(db, receipt([unit!], { payment }));

    const [second] = await sync(db, receipt([unit!], { payment }));

    expect(second).toMatchObject({ status: 'needs_review', unitsSold: 0 });
    expect(second!.issues.map((issue) => issue.type)).toEqual(['PAYMENT_REF_REUSED', 'SERIAL_ALREADY_SOLD']);
    expect(await stockOf(db, OAT, 'STR-BDG')).toMatchObject({ onHand: 1 });
    expect(await count(db, 'payments')).toBe(1);
  });

  it('empat tablet menjual serial yang sama pada saat bersamaan: stok hanya terpotong satu', async () => {
    const [unit] = await supply(db, OAT, 'STR-BDG', 1, 2);
    const results = (await Promise.all([1, 2, 3, 4].map(() => sync(db, receipt([unit!]))))).flat();
    expect(results.filter((result) => result.unitsSold === 1)).toHaveLength(1);
    expect(await stockOf(db, OAT, 'STR-BDG')).toMatchObject({ onHand: 1 });
  });

  it('satu struk bermasalah tidak menahan struk lain di antrean', async () => {
    const [a, b] = await supply(db, OAT, 'STR-BDG', 1, 2);
    const broken = receipt([{ code: 'MGN-TIDAKADA0000', qr: '', pin: '' }], { occurredAt: minutesAgo(20) });
    const results = await sync(db, receipt([a!], { occurredAt: minutesAgo(30) }), broken, receipt([b!]));
    expect(results.map((result) => [result.status, result.unitsSold])).toEqual([
      ['applied', 1],
      ['needs_review', 0],
      ['applied', 1],
    ]);
  });
});

describe('split-brain stok offline vs online', () => {
  it('unit terakhir terjual offline, order online dialihkan ke gudang lain tanpa mengganggu pelanggan', async () => {
    const [last] = await supply(db, OAT, 'STR-BDG', 1, 1);
    const online = await paidOrder(db, [{ sku: OAT, qty: 1 }]); // server mengira unit masih ada
    expect(online.reservations).toMatchObject([{ location: 'STR-BDG', status: 'allocated' }]);
    await supply(db, OAT, 'HUB-SBY', 1, 3);

    const [result] = await sync(db, receipt([last!]));

    expect(result).toMatchObject({
      status: 'applied',
      displacedOrders: [{ orderId: online.id, resolution: 'reallocated', newLocations: ['HUB-SBY'] }],
    });
    const after = await getOrder(db, online.id);
    expect(after.status).toBe('allocated');
    expect(after.reservations).toMatchObject([
      { location: 'STR-BDG', status: 'released' },
      { location: 'HUB-SBY', status: 'allocated' },
    ]);
    expect(await stockOf(db, OAT, 'STR-BDG')).toEqual({ onHand: 0, reserved: 0, quarantine: 0 });
  });

  it('tanpa stok pengganti: penjualan toko tetap sah, order online kembali mengantre dengan tiket CS', async () => {
    const [last] = await supply(db, OAT, 'STR-BDG', 1, 1);
    const online = await paidOrder(db, [{ sku: OAT, qty: 1 }]);

    const [result] = await sync(db, receipt([last!]));

    expect(result).toMatchObject({ unitsSold: 1, displacedOrders: [{ resolution: 'awaiting_stock' }] });
    expect((await getOrder(db, online.id)).status).toBe('paid');
    expect(await listCases(db)).toMatchObject([
      { type: 'PAID_ORDER_WITHOUT_STOCK', orderId: online.id, location: 'STR-BDG' },
    ]);
  });

  it('yang mengalah adalah order belum dibayar, lalu yang paling baru; pembayar pertama dilindungi', async () => {
    const units = await supply(db, OAT, 'STR-BDG', 1, 3);
    const first = await paidOrder(db, [{ sku: OAT, qty: 1 }]);
    const unpaid = await order(db, [{ sku: OAT, qty: 1 }]);
    const latest = await paidOrder(db, [{ sku: OAT, qty: 1 }]);

    const results = await sync(db, receipt([units[0]!], { occurredAt: minutesAgo(2) }), receipt([units[1]!]));

    expect(results.flatMap((result) => result.displacedOrders)).toMatchObject([
      { orderId: unpaid.id, resolution: 'unpaid_order_expired' },
      { orderId: latest.id, resolution: 'awaiting_stock' },
    ]);
    expect((await getOrder(db, first.id)).status).toBe('allocated');
  });

  it('pencegahan: toko offline dan unit buffer tidak ditawarkan ke kanal online', async () => {
    await supply(db, OAT, 'STR-BDG', 1, 5);
    await db.query('UPDATE stock_levels SET online_buffer = 2');
    expect((await getAvailability(db, OAT)).atpOnlineTotal).toBe(3);

    await goOffline(db);
    expect((await getAvailability(db, OAT)).atpOnlineTotal).toBe(0);
    await expect(order(db, [{ sku: OAT, qty: 1 }])).rejects.toMatchObject({ code: 'INSUFFICIENT_STOCK' });

    // Kembali online tetapi antrean belum terkirim: angkanya masih basi, jadi tetap ditutup.
    await heartbeat(db, 'STR-BDG', 4);
    expect((await getAvailability(db, OAT)).atpOnlineTotal).toBe(0);
    await heartbeat(db, 'STR-BDG', 0);
    expect((await getAvailability(db, OAT)).atpOnlineTotal).toBe(3);
  });
});

describe('kasus lapangan', () => {
  it('konsumen menggosok PIN di rumah sebelum toko sempat sync: bukan fraud, dan selesai sendiri', async () => {
    const [unit] = await supply(db, OAT, 'STR-BDG', 1, 1);
    const early = await verifyScan(db, { qr: unit!.qr, pin: unit!.pin, deviceId: 'hp-ibu' });
    expect(early).toMatchObject({ verdict: 'AUTHENTIC', ownership: 'sale_pending' });

    await sync(db, receipt([unit!], { occurredAt: minutesAgo(45) }));

    expect(await serialOf(db, unit!.code)).toMatchObject({ status: 'verified', verified_device_id: 'hp-ibu' });
    expect(await count(db, "anomalies WHERE status = 'open'")).toBe(0);
  });

  it('PIN digosok SEBELUM jam penjualan: tetap anomali, dan pembeli tidak kehilangan haknya', async () => {
    const [unit] = await supply(db, OAT, 'STR-BDG', 1, 1);
    const twoHoursAgo = new Date(Date.now() - 120 * 60_000);
    await verifyScan(db, { qr: unit!.qr, pin: unit!.pin, deviceId: 'hp-oknum' }, twoHoursAgo);

    await sync(db, receipt([unit!], { occurredAt: minutesAgo(10) }));

    expect((await serialOf(db, unit!.code)).status).toBe('sold');
    expect(await count(db, "anomalies WHERE type = 'PIN_BEFORE_SALE' AND status = 'open'")).toBe(1);
    expect(await verifyScan(db, { qr: unit!.qr, pin: unit!.pin, deviceId: 'hp-pembeli' })).toMatchObject({
      ownership: 'verified',
    });
  });

  it('oknum menggosok PIN di rak, lalu pembeli menggosoknya sebelum toko sync: pembeli yang menjadi pemilik', async () => {
    const [unit] = await supply(db, OAT, 'STR-BDG', 1, 1);
    const claim = (deviceId: string, at: string) =>
      verifyScan(db, { qr: unit!.qr, pin: unit!.pin, deviceId }, new Date(at));
    await claim('hp-oknum', minutesAgo(120));
    await claim('hp-pembeli', minutesAgo(5));

    await sync(db, receipt([unit!], { occurredAt: minutesAgo(30) }));

    expect(await serialOf(db, unit!.code)).toMatchObject({ status: 'verified', verified_device_id: 'hp-pembeli' });
    expect(await count(db, "anomalies WHERE type = 'PIN_BEFORE_SALE' AND status = 'open'")).toBe(1);
  });

  it('unit karantina yang telanjur terjual memicu tiket penarikan', async () => {
    const [unit] = await supply(db, OAT, 'STR-BDG', 1, 2);
    await setQuarantine(db, [unit!.code], true, 'recall batch');
    expect(await sync(db, receipt([unit!]))).toMatchObject([
      { status: 'needs_review', unitsSold: 1, issues: [{ type: 'QUARANTINED_UNIT_SOLD' }] },
    ]);
    expect(await stockOf(db, OAT, 'STR-BDG')).toEqual({ onHand: 1, reserved: 0, quarantine: 0 });
  });

  it('unit yang menurut catatan masih di gudang tetapi terjual di toko memotong stok di tempat ia tercatat', async () => {
    const [unit] = await supply(db, OAT, 'WH-JKT', 1, 2);
    expect(await sync(db, receipt([unit!]))).toMatchObject([
      { unitsSold: 1, issues: [{ type: 'SERIAL_LOCATION_MISMATCH' }] },
    ]);
    expect(await stockOf(db, OAT, 'WH-JKT')).toMatchObject({ onHand: 1 });
  });

  it('jam tablet yang terlalu maju tidak menciptakan penjualan di masa depan', async () => {
    const [unit] = await supply(db, OAT, 'STR-BDG', 1, 1);
    await sync(db, receipt([unit!], { occurredAt: minutesAgo(-600) }));
    expect((await serialOf(db, unit!.code)).sold_at.getTime()).toBeLessThanOrEqual(Date.now());
  });

  it('validasi kasir saat online menolak hologram palsu, barcode tertukar, dan unit yang sudah terjual', async () => {
    const [unit, other] = await supply(db, OAT, 'STR-BDG', 1, 2);
    const check = (barcode: string, qr: string) => validateUnit(db, 'STR-BDG', barcode, qr);
    expect(await check(BARCODE[OAT]!, unit!.qr)).toMatchObject({ sku: OAT, priceIdr: PRICE[OAT] });
    await expect(check(BARCODE[OAT]!, 'MGN-X.y')).rejects.toMatchObject({ code: 'INVALID_HOLOGRAM' });
    await expect(check(BARCODE[PRO]!, unit!.qr)).rejects.toMatchObject({ code: 'UNIT_NOT_SELLABLE' });

    await sync(db, receipt([unit!]));

    await expect(check(BARCODE[OAT]!, unit!.qr)).rejects.toMatchObject({ code: 'UNIT_NOT_SELLABLE' });
    expect((await offlineSnapshot(db, 'STR-BDG')).units).toMatchObject([{ serial: other!.code }]);
  });

  it('toko yang tidak dikenal ditolak seluruhnya', async () => {
    await expect(syncPos(db, 'STR-XXX', 'tablet', [receipt([])])).rejects.toMatchObject({ status: 404 });
  });
});
