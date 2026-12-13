import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { AppError } from '../src/lib/errors.js';
import { supply } from '../src/seed.js';
import {
  allocateOrder,
  cancelOrder,
  createOrder,
  expireHolds,
  fulfillOrder,
  getAvailability,
  getOrder,
  payOrder,
  retryPaidOrders,
} from '../src/services/orders.js';
import { setQuarantine } from '../src/services/serials.js';
import { count, OAT, order, paidOrder, PRICE, PRO, receipt, serialOf, stockOf, sync, useDatabase } from './helpers.js';

const db = useDatabase();

const settle = async <T>(work: Promise<T>[]) => {
  const results = await Promise.allSettled(work);
  return {
    ok: results.flatMap((result) => (result.status === 'fulfilled' ? [result.value] : [])),
    errors: results.flatMap((result) => (result.status === 'rejected' ? [result.reason as AppError] : [])),
  };
};

describe('race condition stok', () => {
  it('50 order bersamaan untuk 1 unit terakhir: tepat 1 berhasil, 49 ditolak dengan sopan', async () => {
    await supply(db, OAT, 'WH-JKT', 1, 1);

    const { ok, errors } = await settle(Array.from({ length: 50 }, () => order(db, [{ sku: OAT, qty: 1 }])));

    expect(ok).toHaveLength(1);
    expect(errors.map((error) => error.code)).toEqual(Array(49).fill('INSUFFICIENT_STOCK'));
    expect(await stockOf(db, OAT, 'WH-JKT')).toEqual({ onHand: 1, reserved: 1, quarantine: 0 });
    expect(await count(db, 'orders')).toBe(1); // order yang gagal tidak meninggalkan sampah
  });

  it('lonjakan 80 order di dua gudang: terjual habis persis, tidak lebih dan tidak kurang', async () => {
    await supply(db, OAT, 'WH-JKT', 1, 17);
    await supply(db, OAT, 'HUB-SBY', 1, 13);

    const { ok } = await settle(Array.from({ length: 80 }, () => order(db, [{ sku: OAT, qty: 1 }])));

    expect(ok).toHaveLength(30);
    expect(await stockOf(db, OAT, 'WH-JKT')).toMatchObject({ onHand: 17, reserved: 17 });
    expect(await stockOf(db, OAT, 'HUB-SBY')).toMatchObject({ onHand: 13, reserved: 13 });
  });

  it('keranjang dengan urutan produk berlawanan tidak saling mengunci (deadlock)', async () => {
    await supply(db, OAT, 'WH-JKT', 1, 40);
    await supply(db, PRO, 'WH-JKT', 1, 40);
    const a = { sku: OAT, qty: 1 };
    const b = { sku: PRO, qty: 1 };

    const { ok, errors } = await settle(Array.from({ length: 40 }, (_, i) => order(db, i % 2 ? [a, b] : [b, a])));

    expect(errors).toEqual([]);
    expect(ok).toHaveLength(40);
  });

  it('kasir toko dan order online berebut unit terakhir: hanya satu yang memegang barang', async () => {
    for (let round = 0; round < 10; round++) {
      const [unit] = await supply(db, OAT, 'STR-BDG', 1, 1);
      const [sale, online] = await Promise.allSettled([sync(db, receipt([unit!])), paidOrder(db, [{ sku: OAT, qty: 1 }])]);

      // Penjualan fisik selalu menang; order online ditolak, atau menunggu stok pengganti.
      expect(sale).toMatchObject({ status: 'fulfilled', value: [{ unitsSold: 1 }] });
      if (online.status === 'fulfilled') {
        expect((await getOrder(db, online.value.id)).status).toBe('paid');
        await cancelOrder(db, online.value.id, 'bersihkan ronde');
      } else {
        expect((online.reason as AppError).code).toBe('INSUFFICIENT_STOCK');
      }
      expect(await stockOf(db, OAT, 'STR-BDG')).toEqual({ onHand: 0, reserved: 0, quarantine: 0 });
    }
  });

  it('bayar, batal, dan kedaluwarsa pada saat yang sama: satu pemenang, stok tetap seimbang', async () => {
    await supply(db, OAT, 'WH-JKT', 1, 20);
    for (let round = 0; round < 10; round++) {
      const created = await order(db, [{ sku: OAT, qty: 2 }]);
      await db.query('UPDATE orders SET hold_expires_at = now() WHERE id = $1', [created.id]);
      await settle<unknown>([
        payOrder(db, created.id, { providerRef: randomUUID(), amountIdr: created.totalIdr, method: 'QRIS' }),
        cancelOrder(db, created.id, 'berubah pikiran'),
        expireHolds(db),
      ]);
      const final = await getOrder(db, created.id);
      expect(final.status).toBe('cancelled');
      // Uang yang sempat masuk tidak boleh hilang dari catatan.
      expect(final.payments).toMatchObject([{ status: 'refund_pending' }]);
    }
    expect(await stockOf(db, OAT, 'WH-JKT')).toEqual({ onHand: 20, reserved: 0, quarantine: 0 });
  });
});

describe('idempotensi order', () => {
  it('20 kiriman ulang bersamaan dengan Idempotency-Key sama menghasilkan 1 order', async () => {
    await supply(db, OAT, 'WH-JKT', 1, 20);
    const body = { channel: 'MARKETPLACE', customerRef: 'c-1', lines: [{ sku: OAT, qty: 1 }] };

    const results = await Promise.all(Array.from({ length: 20 }, () => createOrder(db, 'TOKPED-INV-1', body)));

    expect(new Set(results.map((result) => result.response.id)).size).toBe(1);
    expect(results.filter((result) => !result.replayed)).toHaveLength(1);
    expect(await stockOf(db, OAT, 'WH-JKT')).toMatchObject({ reserved: 1 });
  });

  it('kunci sama dengan isi berbeda ditolak', async () => {
    await supply(db, OAT, 'WH-JKT', 1, 5);
    await order(db, [{ sku: OAT, qty: 1 }], 'kunci-1');
    await expect(order(db, [{ sku: OAT, qty: 2 }], 'kunci-1')).rejects.toMatchObject({
      status: 422,
      code: 'IDEMPOTENCY_KEY_REUSED',
    });
  });

  it('percobaan yang gagal tidak menghanguskan kuncinya: setelah restock, kunci sama bisa berhasil', async () => {
    await expect(order(db, [{ sku: OAT, qty: 1 }], 'kunci-2')).rejects.toMatchObject({ code: 'INSUFFICIENT_STOCK' });
    await supply(db, OAT, 'WH-JKT', 1, 1);
    expect((await order(db, [{ sku: OAT, qty: 1 }], 'kunci-2')).status).toBe('created');
  });

  it('webhook pembayaran yang dikirim berulang hanya mencatat satu pembayaran', async () => {
    await supply(db, OAT, 'WH-JKT', 1, 5);
    const created = await order(db, [{ sku: OAT, qty: 1 }]);
    const payment = { providerRef: 'QRIS-1', amountIdr: created.totalIdr, method: 'QRIS' };

    const results = await Promise.all(Array.from({ length: 10 }, () => payOrder(db, created.id, payment)));

    expect(results.filter((result) => result.outcome === 'allocated')).toHaveLength(1);
    expect(results.filter((result) => result.outcome === 'replayed')).toHaveLength(9);
    expect(await count(db, 'payments')).toBe(1);
  });
});

describe('siklus hidup order', () => {
  it('created -> paid -> allocated -> fulfilled memindahkan unit fisik ke pelanggan', async () => {
    await supply(db, OAT, 'WH-JKT', 1, 3);
    const created = await order(db, [{ sku: OAT, qty: 2 }]);
    expect(created).toMatchObject({ status: 'created', totalIdr: 2 * PRICE[OAT]! });

    const paid = await payOrder(db, created.id, { providerRef: 'p-1', amountIdr: created.totalIdr, method: 'QRIS' });
    expect(paid.outcome).toBe('allocated');

    const done = await fulfillOrder(db, created.id);
    expect(done.history.map((event: { to: string }) => event.to)).toEqual(['created', 'paid', 'allocated', 'fulfilled']);
    expect(done.units).toHaveLength(2);
    expect(await serialOf(db, done.units[0]!)).toMatchObject({ status: 'sold', sold_channel: 'D2C' });
    expect(await stockOf(db, OAT, 'WH-JKT')).toEqual({ onHand: 1, reserved: 0, quarantine: 0 });

    await fulfillOrder(db, created.id); // klik ganda tidak mengirim dua kali
    expect(await stockOf(db, OAT, 'WH-JKT')).toMatchObject({ onHand: 1 });
  });

  it('unit yang lebih dulu kedaluwarsa dikirim lebih dulu (FEFO)', async () => {
    await supply(db, OAT, 'WH-JKT', 1, 2, '2028-12-31');
    const soon = await supply(db, OAT, 'WH-JKT', 1, 2, '2027-03-31');
    const { id } = await paidOrder(db, [{ sku: OAT, qty: 2 }]);
    expect((await fulfillOrder(db, id)).units).toEqual(soon.map((unit) => unit.code).sort());
  });

  it('pembatalan melepas stok dan meminta refund', async () => {
    await supply(db, OAT, 'WH-JKT', 1, 2);
    const { id } = await paidOrder(db, [{ sku: OAT, qty: 2 }]);

    const cancelled = await cancelOrder(db, id, 'alamat salah');

    expect(cancelled).toMatchObject({ status: 'cancelled', payments: [{ status: 'refund_pending' }] });
    expect(await stockOf(db, OAT, 'WH-JKT')).toEqual({ onHand: 2, reserved: 0, quarantine: 0 });
    await expect(fulfillOrder(db, id)).rejects.toMatchObject({ code: 'ILLEGAL_ORDER_TRANSITION' });
  });

  it('order yang belum dibayar atau sudah dikirim tidak bisa melompati alurnya', async () => {
    await supply(db, OAT, 'WH-JKT', 1, 2);
    const unpaid = await order(db, [{ sku: OAT, qty: 1 }]);
    await expect(fulfillOrder(db, unpaid.id)).rejects.toMatchObject({ code: 'ILLEGAL_ORDER_TRANSITION' });
    await expect(allocateOrder(db, unpaid.id)).rejects.toMatchObject({ code: 'ILLEGAL_ORDER_TRANSITION' });

    const { id } = await paidOrder(db, [{ sku: OAT, qty: 1 }]);
    await fulfillOrder(db, id);
    await expect(cancelOrder(db, id, 'terlambat')).rejects.toMatchObject({ code: 'ILLEGAL_ORDER_TRANSITION' });
  });

  it('order yang tidak dibayar dilepas, dan pembayaran yang datang terlambat ditandai refund', async () => {
    await supply(db, OAT, 'WH-JKT', 1, 1);
    const late = await order(db, [{ sku: OAT, qty: 1 }]);
    expect(await expireHolds(db)).toBe(0);
    await db.query("UPDATE orders SET hold_expires_at = now() - interval '1 minute'");
    expect(await expireHolds(db)).toBe(1);
    expect(await stockOf(db, OAT, 'WH-JKT')).toMatchObject({ reserved: 0 });

    const payment = await payOrder(db, late.id, { providerRef: 'telat', amountIdr: late.totalIdr, method: 'VA' });
    expect(payment.outcome).toBe('refund_pending');
    expect(await count(db, "reconciliation_cases WHERE type = 'PAYMENT_AFTER_CANCEL'")).toBe(1);
  });

  it('pelanggan yang membayar dua kali dengan referensi berbeda mendapat refund untuk yang kedua', async () => {
    await supply(db, OAT, 'WH-JKT', 1, 1);
    const created = await order(db, [{ sku: OAT, qty: 1 }]);
    await payOrder(db, created.id, { providerRef: 'a', amountIdr: created.totalIdr, method: 'VA' });
    const second = await payOrder(db, created.id, { providerRef: 'b', amountIdr: created.totalIdr, method: 'VA' });
    expect(second.outcome).toBe('refund_pending');
    expect(second.order.status).toBe('allocated');
  });

  it('karantina mengurangi ATP, dan order yang kehilangan unit dilayani lagi setelah restock', async () => {
    const units = await supply(db, OAT, 'WH-JKT', 1, 3);
    const { id } = await paidOrder(db, [{ sku: OAT, qty: 2 }]);

    await setQuarantine(db, units.slice(0, 2).map((unit) => unit.code), true, 'segel rusak');
    expect(await getAvailability(db, OAT)).toMatchObject({ atpOnlineTotal: 1 });
    expect((await getOrder(db, id)).status).toBe('paid');

    await supply(db, OAT, 'WH-JKT', 1, 5);
    expect(await retryPaidOrders(db)).toBe(1);
    expect((await getOrder(db, id)).status).toBe('allocated');
    expect(await count(db, "reconciliation_cases WHERE status = 'open'")).toBe(0);
  });
});

it('database menolak overselling walau kode aplikasi dilewati', async () => {
  await supply(db, OAT, 'WH-JKT', 1, 1);
  await expect(db.query('UPDATE stock_levels SET reserved = 2 WHERE on_hand = 1')).rejects.toThrow(/stock_no_oversell/);
  await expect(db.query('DELETE FROM stock_ledger')).rejects.toThrow(/append-only/);
});
