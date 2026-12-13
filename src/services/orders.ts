import { config } from '../config.js';
import type { Db, Tx } from '../db/pool.js';
import { withTransaction } from '../db/pool.js';
import { assertOrderTransition } from '../domain/order-state.js';
import { AppError, notFound } from '../lib/errors.js';
import { runIdempotent } from '../lib/idempotency.js';
import { settleClaims } from './loyalty.js';
import { openCase, reserve, transitionOrder, type OrderRow } from './reservations.js';
import { transitionSerials, type SerialRow } from './serials.js';
import { lockStock, onlineAtp } from './stock.js';

/*
 * Urutan kunci di seluruh aplikasi: idempotency key -> order -> stok -> serial.
 * Selama semua alur mengikutinya, tidak ada dua transaksi yang saling menunggu.
 */

export interface CreateOrderInput {
  channel: string;
  customerRef: string;
  lines: { sku: string; qty: number }[];
}

async function lockOrder(tx: Tx, id: string): Promise<OrderRow> {
  const { rows } = await tx.query('SELECT id, status, total_idr AS "totalIdr" FROM orders WHERE id = $1 FOR UPDATE', [id]);
  if (!rows[0]) throw notFound(`Order ${id}`);
  return rows[0] as OrderRow;
}

/**
 * Stok ditahan SAAT ORDER DIBUAT, bukan saat dibayar, dengan batas waktu bayar.
 * Dengan begitu tidak ada dua pelanggan yang sama-sama membayar unit terakhir.
 */
export async function createOrder(db: Db, idempotencyKey: string, input: CreateOrderInput) {
  return withTransaction(db, (tx) =>
    runIdempotent(tx, 'orders.create', idempotencyKey, input, async () => {
      const wanted = new Map<string, number>();
      for (const line of input.lines) wanted.set(line.sku, (wanted.get(line.sku) ?? 0) + line.qty);

      const { rows } = await tx.query('SELECT id, sku, price_idr AS "priceIdr" FROM products WHERE sku = ANY($1)', [
        [...wanted.keys()],
      ]);
      const products = rows as { id: number; sku: string; priceIdr: number }[];
      const unknown = [...wanted.keys()].filter((sku) => !products.some((product) => product.sku === sku));
      if (unknown.length > 0) throw notFound(`SKU ${unknown.join(', ')}`);

      // Harga selalu dari server, tidak pernah dari klien.
      const totalIdr = products.reduce((total, product) => total + product.priceIdr * wanted.get(product.sku)!, 0);
      const created = await tx.query(
        `INSERT INTO orders (channel, customer_ref, total_idr, hold_expires_at)
         VALUES ($1, $2, $3, now() + make_interval(mins => $4::int)) RETURNING id, hold_expires_at AS "holdExpiresAt"`,
        [input.channel, input.customerRef, totalIdr, config.orderHoldMinutes],
      );
      const { id, holdExpiresAt } = created.rows[0] as { id: string; holdExpiresAt: Date };
      await tx.query("INSERT INTO order_events (order_id, to_status) VALUES ($1, 'created')", [id]);

      const stock = await lockStock(tx, products.map((product) => product.id));
      for (const product of products) {
        const qty = wanted.get(product.sku)!;
        const picks = stock.planOnline(product.id, qty);
        if (!picks) {
          throw new AppError(409, 'INSUFFICIENT_STOCK', `Stok ${product.sku} tidak mencukupi`, { sku: product.sku, requested: qty });
        }
        await tx.query('INSERT INTO order_lines (order_id, product_id, qty, unit_price_idr) VALUES ($1, $2, $3, $4)', [
          id,
          product.id,
          qty,
          product.priceIdr,
        ]);
        await reserve(tx, stock, id, product.id, picks, 'held');
      }
      return { id, status: 'created' as const, totalIdr, holdExpiresAt: holdExpiresAt.toISOString() };
    }),
  );
}

export interface PayInput {
  providerRef: string;
  amountIdr: number;
  method: string;
}

/**
 * Webhook pembayaran. Uang yang sudah berpindah SELALU dicatat, termasuk yang datang
 * terlambat atau ganda; yang tidak semestinya ditandai refund, bukan ditolak diam-diam.
 */
export async function payOrder(db: Db, id: string, input: PayInput) {
  const outcome = await withTransaction(db, async (tx) => {
    const order = await lockOrder(tx, id);
    const previous = await tx.query('SELECT order_id FROM payments WHERE provider_ref = $1', [input.providerRef]);
    if (previous.rows[0]) {
      if (previous.rows[0].order_id === id) return 'replayed' as const;
      throw new AppError(409, 'PAYMENT_REF_REUSED', 'Referensi pembayaran ini sudah tercatat untuk transaksi lain');
    }
    if (input.amountIdr !== order.totalIdr) {
      throw new AppError(422, 'AMOUNT_MISMATCH', 'Nominal pembayaran tidak sama dengan total order', {
        expected: order.totalIdr,
        received: input.amountIdr,
      });
    }
    const expected = order.status === 'created';
    await tx.query(
      'INSERT INTO payments (order_id, method, provider_ref, amount_idr, status) VALUES ($1, $2, $3, $4, $5)',
      [id, input.method, input.providerRef, input.amountIdr, expected ? 'captured' : 'refund_pending'],
    );
    if (!expected) {
      await openCase(tx, {
        type: order.status === 'cancelled' ? 'PAYMENT_AFTER_CANCEL' : 'DOUBLE_PAYMENT',
        severity: 'high',
        orderId: id,
        details: { providerRef: input.providerRef, amountIdr: input.amountIdr, action: 'refund' },
      });
      return 'refund_pending' as const;
    }
    await transitionOrder(tx, order, 'paid', `${input.method} ${input.providerRef}`);
    if (await tryAllocate(tx, order)) return 'allocated' as const;
    await openCase(tx, {
      type: 'PAID_ORDER_WITHOUT_STOCK',
      severity: 'high',
      orderId: id,
      details: { cause: 'stok hilang saat pelanggan sedang membayar' },
    });
    return 'awaiting_stock' as const;
  });
  return { outcome, order: await getOrder(db, id) };
}

/**
 * Melengkapi reservasi yang kurang lalu mengesahkan semuanya. Biasanya reservasinya
 * masih utuh sejak order dibuat; kekurangan hanya muncul setelah konflik stok.
 */
async function tryAllocate(tx: Tx, order: OrderRow): Promise<boolean> {
  const { rows } = await tx.query(
    `SELECT l.product_id AS "productId", (l.qty - coalesce(sum(r.qty), 0))::int AS missing
     FROM order_lines l
     LEFT JOIN reservations r ON r.order_id = l.order_id AND r.product_id = l.product_id AND r.status IN ('held', 'allocated')
     WHERE l.order_id = $1 GROUP BY l.product_id, l.qty HAVING l.qty > coalesce(sum(r.qty), 0)`,
    [order.id],
  );
  const missing = rows as { productId: number; missing: number }[];
  if (missing.length > 0) {
    const stock = await lockStock(tx, missing.map((line) => line.productId));
    const plans = missing.map((line) => ({ ...line, picks: stock.planOnline(line.productId, line.missing) }));
    if (plans.some((plan) => plan.picks === null)) return false;
    for (const plan of plans) await reserve(tx, stock, order.id, plan.productId, plan.picks!, 'allocated');
  }
  await tx.query("UPDATE reservations SET status = 'allocated' WHERE order_id = $1 AND status = 'held'", [order.id]);
  await transitionOrder(tx, order, 'allocated');
  await resolveStockCases(tx, order.id);
  return true;
}

const resolveStockCases = (tx: Tx, orderId: string) =>
  tx.query(
    `UPDATE reconciliation_cases SET status = 'resolved', resolved_at = now()
     WHERE order_id = $1 AND type = 'PAID_ORDER_WITHOUT_STOCK' AND status = 'open'`,
    [orderId],
  );

export async function allocateOrder(db: Db, id: string) {
  await withTransaction(db, async (tx) => {
    const order = await lockOrder(tx, id);
    if (order.status === 'allocated') return;
    assertOrderTransition(order.status, 'allocated');
    if (!(await tryAllocate(tx, order))) {
      throw new AppError(409, 'INSUFFICIENT_STOCK', 'Belum ada stok untuk melengkapi order ini');
    }
  });
  return getOrder(db, id);
}

/** Mengambil unit fisik (FEFO: yang kedaluwarsa lebih dulu keluar lebih dulu) dan mengirimkannya. */
export async function fulfillOrder(db: Db, id: string) {
  await withTransaction(db, async (tx) => {
    const order = await lockOrder(tx, id);
    if (order.status === 'fulfilled') return;
    assertOrderTransition(order.status, 'fulfilled');

    const { rows } = await tx.query(
      `SELECT r.product_id AS "productId", r.location_id AS "locationId", sum(r.qty)::int AS qty, o.channel
       FROM reservations r JOIN orders o ON o.id = r.order_id
       WHERE r.order_id = $1 AND r.status = 'allocated'
       GROUP BY r.product_id, r.location_id, o.channel ORDER BY r.product_id, r.location_id`,
      [id],
    );
    const picks = rows as { productId: number; locationId: number; qty: number; channel: string }[];
    const stock = await lockStock(tx, [...new Set(picks.map((p) => p.productId))], [...new Set(picks.map((p) => p.locationId))]);

    const ref = { refType: 'order', refId: id };
    for (const pick of picks) {
      const found = await tx.query(
        `SELECT s.id, s.code, s.product_id AS "productId", s.carton_id AS "cartonId", s.status,
                s.current_location_id AS "locationId", s.quarantined, s.verified_device_id AS "verifiedDeviceId"
         FROM serials s JOIN batches b ON b.id = s.batch_id
         WHERE s.product_id = $1 AND s.current_location_id = $2
           AND s.status IN ('in_warehouse', 'distributed') AND NOT s.quarantined
         ORDER BY b.expires_on, s.id LIMIT $3 FOR UPDATE OF s`,
        [pick.productId, pick.locationId, pick.qty],
      );
      const serials = found.rows as SerialRow[];
      if (serials.length < pick.qty) {
        throw new AppError(409, 'PICK_SHORTAGE', 'Unit fisik lebih sedikit daripada catatan stok; perlu stock opname');
      }
      // Diserahkan ke kurir = distributed, menjadi milik pelanggan = sold. Dua jejak
      // terpisah supaya riwayat D2C berbentuk sama dengan kanal lain.
      await transitionSerials(tx, serials.filter((s) => s.status === 'in_warehouse'), 'distributed', ref);
      await transitionSerials(tx, serials, 'sold', { ...ref, soldChannel: pick.channel });
      // Kode gosok yang dipakai selagi unit masih di rak tidak boleh menduduki hak pembelinya.
      for (const serial of serials) await settleClaims(tx, serial, null);
      await stock.move(pick.productId, pick.locationId, {
        onHand: -pick.qty,
        reserved: -pick.qty,
        reason: 'ORDER_FULFILLED',
        ...ref,
      });
    }
    await tx.query("UPDATE reservations SET status = 'consumed' WHERE order_id = $1 AND status = 'allocated'", [id]);
    await transitionOrder(tx, order, 'fulfilled');
  });
  return getOrder(db, id);
}

async function cancelLocked(tx: Tx, order: OrderRow, reason: string): Promise<void> {
  const { rows } = await tx.query(
    `SELECT id, product_id AS "productId", location_id AS "locationId", qty FROM reservations
     WHERE order_id = $1 AND status IN ('held', 'allocated')`,
    [order.id],
  );
  const held = rows as { id: number; productId: number; locationId: number; qty: number }[];
  if (held.length > 0) {
    const stock = await lockStock(tx, [...new Set(held.map((r) => r.productId))], [...new Set(held.map((r) => r.locationId))]);
    for (const reservation of held) {
      await stock.move(reservation.productId, reservation.locationId, {
        reserved: -reservation.qty,
        reason: 'RESERVATION_RELEASED',
        refType: 'order',
        refId: order.id,
      });
    }
    await tx.query("UPDATE reservations SET status = 'released' WHERE id = ANY($1)", [held.map((r) => r.id)]);
  }
  await transitionOrder(tx, order, 'cancelled', reason);
  await resolveStockCases(tx, order.id);
  const refund = await tx.query(
    "UPDATE payments SET status = 'refund_pending' WHERE order_id = $1 AND status = 'captured' RETURNING amount_idr, provider_ref",
    [order.id],
  );
  if (refund.rows[0]) {
    await openCase(tx, {
      type: 'REFUND_REQUIRED',
      severity: 'medium',
      orderId: order.id,
      details: { amountIdr: refund.rows[0].amount_idr, providerRef: refund.rows[0].provider_ref, reason },
    });
  }
}

export async function cancelOrder(db: Db, id: string, reason: string) {
  await withTransaction(db, async (tx) => {
    const order = await lockOrder(tx, id);
    if (order.status !== 'cancelled') await cancelLocked(tx, order, reason);
  });
  return getOrder(db, id);
}

/** Dijalankan berkala: melepas stok order yang tidak dibayar sampai batas waktunya. */
export async function expireHolds(db: Db): Promise<number> {
  const { rows } = await db.query("SELECT id FROM orders WHERE status = 'created' AND hold_expires_at <= now() LIMIT 200");
  let expired = 0;
  for (const { id } of rows) {
    await withTransaction(db, async (tx) => {
      // Dicek ulang setelah terkunci: pelanggan bisa saja baru selesai membayar.
      const locked = await tx.query(
        `SELECT id, status, total_idr AS "totalIdr" FROM orders
         WHERE id = $1 AND status = 'created' AND hold_expires_at <= now() FOR UPDATE SKIP LOCKED`,
        [id],
      );
      if (!locked.rows[0]) return;
      await cancelLocked(tx, locked.rows[0] as OrderRow, 'Batas waktu pembayaran habis');
      expired++;
    });
  }
  return expired;
}

/** Dijalankan berkala: order berbayar yang kehilangan stok dilayani lagi, yang terlama lebih dulu. */
export async function retryPaidOrders(db: Db): Promise<number> {
  const { rows } = await db.query("SELECT id FROM orders WHERE status = 'paid' ORDER BY created_at LIMIT 200");
  let allocated = 0;
  for (const { id } of rows) {
    await withTransaction(db, async (tx) => {
      const order = await lockOrder(tx, id);
      if (order.status === 'paid' && (await tryAllocate(tx, order))) allocated++;
    });
  }
  return allocated;
}

export async function getOrder(db: Db, id: string) {
  const order = await db.query(
    `SELECT id, channel, customer_ref AS "customerRef", status, total_idr AS "totalIdr",
            hold_expires_at AS "holdExpiresAt", created_at AS "createdAt" FROM orders WHERE id = $1`,
    [id],
  );
  if (!order.rows[0]) throw notFound(`Order ${id}`);
  const [lines, reservations, payments, events, units, returns] = await Promise.all([
    db.query(
      `SELECT p.sku, l.qty, l.unit_price_idr AS "unitPriceIdr"
       FROM order_lines l JOIN products p ON p.id = l.product_id WHERE l.order_id = $1 ORDER BY p.sku`, [id]),
    db.query(
      `SELECT p.sku, l.code AS location, r.qty, r.status FROM reservations r
       JOIN products p ON p.id = r.product_id JOIN locations l ON l.id = r.location_id WHERE r.order_id = $1 ORDER BY r.id`, [id]),
    db.query(
      'SELECT provider_ref AS "providerRef", method, amount_idr AS "amountIdr", status FROM payments WHERE order_id = $1 ORDER BY id', [id]),
    db.query('SELECT from_status AS "from", to_status AS "to", note, at FROM order_events WHERE order_id = $1 ORDER BY id', [id]),
    db.query('SELECT code FROM serials WHERE sold_ref = $1 ORDER BY code', [`order:${id}`]),
    db.query(
      `SELECT s.code AS serial, r.condition, r.disposition, r.refund_idr AS "refundIdr", r.returned_at AS "returnedAt"
       FROM returns r JOIN serials s ON s.id = r.serial_id WHERE r.order_id = $1 ORDER BY r.id`, [id]),
  ]);
  return {
    ...order.rows[0],
    lines: lines.rows,
    reservations: reservations.rows,
    payments: payments.rows,
    units: units.rows.map((row) => row.code as string),
    returns: returns.rows,
    history: events.rows,
  };
}

/** Angka ketersediaan satu SKU per lokasi; hanya untuk tampilan, keputusan selalu diambil di bawah kunci. */
export async function getAvailability(db: Db, sku: string) {
  const { rows } = await db.query(
    `SELECT l.code AS location, l.type, s.on_hand AS "onHand", s.reserved, s.quarantine, s.online_buffer AS "onlineBuffer",
            s.on_hand - s.reserved - s.quarantine AS atp,
            l.sells_online AND (l.type <> 'STORE'
              OR coalesce(l.last_heartbeat_at > now() - make_interval(mins => $2::int), false)) AS "servesOnline"
     FROM products p JOIN stock_levels s ON s.product_id = p.id JOIN locations l ON l.id = s.location_id
     WHERE p.sku = $1 ORDER BY l.fulfillment_priority, l.id`,
    [sku, config.storeOfflineAfterMinutes],
  );
  if (rows.length === 0) throw notFound(`Stok SKU ${sku}`);
  const locations = rows.map((row) => ({ ...row, atpOnline: onlineAtp(row) }));
  return { sku, atpOnlineTotal: locations.reduce((total, row) => total + row.atpOnline, 0), locations };
}
