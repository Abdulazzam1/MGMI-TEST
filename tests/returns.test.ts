import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import type { AppError } from '../src/lib/errors.js';
import { createApp } from '../src/http/app.js';
import { seedApiKeys, supply, type Unit } from '../src/seed.js';
import { listCases } from '../src/services/command-center.js';
import { claimPoints, getAccount, redeemPoints } from '../src/services/loyalty.js';
import { fulfillOrder, getAvailability, getOrder } from '../src/services/orders.js';
import { createReturn, type ReturnInput } from '../src/services/returns.js';
import { setQuarantine, traceSerial } from '../src/services/serials.js';
import { verifyScan } from '../src/services/verification.js';
import { count, OAT, paidOrder, PRICE, receipt, serialOf, stockOf, sync, useDatabase } from './helpers.js';

const db = useDatabase();
const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

const giveBack = (unit: Unit, overrides: Partial<ReturnInput> = {}, key: string = randomUUID()) =>
  createReturn(db, key, { serial: unit.code, location: 'STR-BDG', condition: 'SEALED', reason: 'salah rasa', ...overrides });

/** Unit yang terjual di kasir toko, dari stok toko sebanyak `stock`. */
async function soldAtStore(stock = 3) {
  const units = await supply(db, OAT, 'STR-BDG', 1, stock);
  const sale = receipt([units[0]!], { occurredAt: ago(60), payment: { method: 'QRIS', providerRef: `QR-${randomUUID()}` } });
  await sync(db, sale);
  return { unit: units[0]!, sale };
}

describe('retur mengembalikan barang, uang, dan poin sekaligus', () => {
  it('order online, segel utuh: unit kembali bisa dijual, refund dan riwayatnya tercatat', async () => {
    const [unit] = await supply(db, OAT, 'WH-JKT', 1, 1);
    const { id } = await paidOrder(db, [{ sku: OAT, qty: 1 }]);
    await fulfillOrder(db, id);
    expect((await getAvailability(db, OAT)).atpOnlineTotal).toBe(0);

    const { response } = await giveBack(unit!, { location: 'WH-JKT' });

    expect(response).toMatchObject({ disposition: 'restocked', refundIdr: PRICE[OAT], pointsReversed: 0 });
    expect((await getAvailability(db, OAT)).atpOnlineTotal).toBe(1);
    expect(await stockOf(db, OAT, 'WH-JKT')).toEqual({ onHand: 1, reserved: 0, quarantine: 0 });
    expect(await getOrder(db, id)).toMatchObject({
      status: 'fulfilled', units: [], returns: [{ serial: unit!.code, disposition: 'restocked', refundIdr: PRICE[OAT] }],
    });
    expect((await traceSerial(db, unit!.code)).history.map((event: { to: string }) => event.to)).toEqual([
      'produced', 'in_warehouse', 'distributed', 'sold', 'returned', 'in_warehouse',
    ]);
  });

  it('penjualan kasir: refund sebesar harga di struk, merujuk pembayaran aslinya', async () => {
    const { unit, sale } = await soldAtStore();
    const { response } = await giveBack(unit);
    expect(response).toMatchObject({ disposition: 'restocked', refundIdr: PRICE[OAT] });
    expect(await stockOf(db, OAT, 'STR-BDG')).toEqual({ onHand: 3, reserved: 0, quarantine: 0 });
    expect(await listCases(db)).toMatchObject([{
      type: 'REFUND_REQUIRED', serial: unit.code, clientTxnId: sale.clientTxnId,
      details: { amountIdr: PRICE[OAT], providerRef: sale.payment.providerRef },
    }]);
  });

  it.each(['DAMAGED', 'OPENED'] as const)('kondisi %s masuk karantina dan tidak menambah ATP', async (condition) => {
    const { unit } = await soldAtStore();
    expect((await giveBack(unit, { condition })).response.disposition).toBe('quarantined');
    expect(await stockOf(db, OAT, 'STR-BDG')).toEqual({ onHand: 3, reserved: 0, quarantine: 1 });
    expect((await getAvailability(db, OAT)).atpOnlineTotal).toBe(2);
  });

  it('poin dari unit itu dibalik; bila sudah ditukar, saldonya minus dan penukaran berikutnya tertahan', async () => {
    const { unit } = await soldAtStore();
    const claim = await claimPoints(db, { qr: unit.qr, pin: unit.pin, phone: '081234567890', deviceId: 'hp' });
    const accountId = claim.accountId!;
    await redeemPoints(db, 'tukar-1', { accountId, points: 200, reward: 'Voucher' });

    const { response } = await giveBack(unit, { condition: 'OPENED' });

    expect(response.pointsReversed).toBe(claim.points!.amount);
    expect(await getAccount(db, accountId)).toMatchObject({ balance: -200, pending: 0 });
    expect(await count(db, "point_ledger WHERE status = 'rejected' AND rejected_reason = 'RETURNED'")).toBe(1);
    await expect(redeemPoints(db, 'tukar-2', { accountId, points: 1, reward: 'x' })).rejects.toMatchObject({ code: 'INSUFFICIENT_POINTS' });
  });
});

describe('retur hanya terjadi sekali', () => {
  it('Idempotency-Key yang sama, sepuluh kali bersamaan: satu barang, satu refund', async () => {
    const { unit } = await soldAtStore();
    const results = await Promise.all(Array.from({ length: 10 }, () => giveBack(unit, {}, 'retur-1')));
    expect(results.filter((result) => !result.replayed)).toHaveLength(1);
    expect(new Set(results.map((result) => result.response.id)).size).toBe(1);
    expect(await count(db, 'returns')).toBe(1);
    expect(await count(db, "reconciliation_cases WHERE type = 'REFUND_REQUIRED'")).toBe(1);
    expect(await stockOf(db, OAT, 'STR-BDG')).toMatchObject({ onHand: 3 });
  });

  it('dua petugas memproses unit yang sama dengan kunci berbeda, di dua lokasi: yang kedua ditolak', async () => {
    const { unit } = await soldAtStore();
    const results = await Promise.allSettled(
      ['STR-BDG', 'WH-JKT', 'HUB-SBY', 'STR-BDG'].map((location) => giveBack(unit, { location })),
    );
    const errors = results.flatMap((result) => (result.status === 'rejected' ? [(result.reason as AppError).code] : []));
    expect(errors).toEqual(Array(3).fill('ALREADY_RETURNED'));
    expect(await count(db, 'returns')).toBe(1);
  });

  it('serial yang tidak pernah terjual, dibeli di kanal lain, atau tidak dikenal ditolak', async () => {
    const [unsold] = await supply(db, OAT, 'STR-BDG', 1, 1);
    await expect(giveBack(unsold!)).rejects.toMatchObject({ code: 'NOT_SOLD' });

    const [indomaret] = await supply(db, OAT, 'IDM-SMG', 1, 1);
    await verifyScan(db, { qr: indomaret!.qr, pin: indomaret!.pin, deviceId: 'hp' });
    await expect(giveBack(indomaret!)).rejects.toMatchObject({ code: 'SALE_NOT_OURS' });

    await expect(giveBack({ ...unsold!, code: 'MGN-TIDAKADA0000' })).rejects.toMatchObject({ status: 404 });
    const { unit } = await soldAtStore();
    await expect(giveBack(unit, { location: 'IDM-SMG' })).rejects.toMatchObject({ code: 'INVALID_RETURN_LOCATION' });
    expect(await count(db, 'returns')).toBe(0);
  });
});

describe('unit retur tidak boleh menipu pembeli berikutnya', () => {
  it('petugas menulis "segel utuh", tetapi kode gosoknya pernah dipakai: tetap karantina, dan tidak bisa dilepas', async () => {
    const { unit } = await soldAtStore();
    await verifyScan(db, { qr: unit.qr, pin: unit.pin, deviceId: 'hp' });

    expect((await giveBack(unit)).response.disposition).toBe('quarantined');
    expect(await setQuarantine(db, [unit.code], false, 'sudah dicek')).toMatchObject({ changed: [], skipped: [unit.code] });
    expect(await serialOf(db, unit.code)).toMatchObject({ quarantined: true, verified_at: null, sold_at: null });
  });

  it('unit yang rusak kemasannya tetapi belum dibuka boleh dilepas setelah lolos pemeriksaan', async () => {
    const { unit } = await soldAtStore();
    await giveBack(unit, { condition: 'DAMAGED' });
    expect((await setQuarantine(db, [unit.code], false, 'hanya kardus luar')).changed).toEqual([unit.code]);
    expect(await stockOf(db, OAT, 'STR-BDG')).toEqual({ onHand: 3, reserved: 0, quarantine: 0 });
  });

  it('unit recall yang telanjur terjual kembali ke karantina walau segelnya utuh', async () => {
    const [unit] = await supply(db, OAT, 'STR-BDG', 1, 1);
    await setQuarantine(db, [unit!.code], true, 'recall');
    await sync(db, receipt([unit!], { occurredAt: ago(60) }));
    expect((await giveBack(unit!)).response.disposition).toBe('quarantined');
  });
});

describe('setelah diretur', () => {
  it('unit bisa terjual lagi di kasir, diretur lagi, dan tiap penjualan di-refund tepat sekali', async () => {
    const { unit } = await soldAtStore(1);
    await giveBack(unit);
    expect(await sync(db, receipt([unit]))).toMatchObject([{ status: 'applied', unitsSold: 1, issues: [] }]);
    expect(await stockOf(db, OAT, 'STR-BDG')).toMatchObject({ onHand: 0 });
    await giveBack(unit);
    expect(await count(db, 'returns')).toBe(2);
    expect(await count(db, "pos_transaction_items WHERE outcome = 'returned'")).toBe(2);
  });

  it('struk lama yang baru ter-sync setelah retur tidak memotong stok lagi', async () => {
    const { unit, sale } = await soldAtStore();
    await giveBack(unit);
    expect(await sync(db, sale)).toMatchObject([{ status: 'duplicate' }]);
    const retyped = receipt([unit], { occurredAt: ago(58) }); // diketik ulang di tablet kedua, UUID berbeda
    expect(await sync(db, retyped)).toMatchObject([
      { status: 'needs_review', unitsSold: 0, issues: [{ type: 'SERIAL_ALREADY_SOLD' }] },
    ]);
    expect(await stockOf(db, OAT, 'STR-BDG')).toMatchObject({ onHand: 3 });
  });

  it('lewat HTTP: barang retur yang layak langsung diberikan ke order berbayar yang menunggu', async () => {
    const server = createApp(db).listen(0);
    try {
      const { CS, STORE_DEVICE } = await seedApiKeys(db);
      const { unit } = await soldAtStore(1);
      await supply(db, OAT, 'WH-JKT', 1, 1);
      const waiting = await paidOrder(db, [{ sku: OAT, qty: 1 }]);
      const { rows } = await db.query("SELECT code FROM serials WHERE status = 'in_warehouse'");
      await setQuarantine(db, [rows[0].code], true, 'cek'); // stoknya hilang setelah dibayar
      expect((await getOrder(db, waiting.id)).status).toBe('paid');

      const post = (key: string, headers = {}) =>
        fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/returns`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}`, ...headers },
          body: JSON.stringify({ serial: unit.code, location: 'STR-BDG', condition: 'SEALED', reason: 'batal' }),
        });
      expect((await post(STORE_DEVICE)).status).toBe(403);
      expect((await post(CS)).status).toBe(400); // Idempotency-Key wajib
      expect((await post(CS, { 'Idempotency-Key': 'r-1' })).status).toBe(201);
      expect((await post(CS, { 'Idempotency-Key': 'r-1' })).status).toBe(200);
      expect((await getOrder(db, waiting.id)).status).toBe('allocated');
    } finally {
      server.close();
    }
  });
});
