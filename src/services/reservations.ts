import type { Tx } from '../db/pool.js';
import { assertOrderTransition, type OrderStatus } from '../domain/order-state.js';
import { RetryableError } from '../lib/errors.js';
import { atp, type LockedStock, type Pick } from './stock.js';

export interface OrderRow {
  id: string;
  status: OrderStatus;
  totalIdr: number;
}

/** Pemanggil wajib sudah mengunci baris order. */
export async function transitionOrder(tx: Tx, order: OrderRow, to: OrderStatus, note = ''): Promise<void> {
  assertOrderTransition(order.status, to);
  await tx.query('UPDATE orders SET status = $2 WHERE id = $1', [order.id, to]);
  await tx.query('INSERT INTO order_events (order_id, from_status, to_status, note) VALUES ($1, $2, $3, $4)', [
    order.id,
    order.status,
    to,
    note,
  ]);
  order.status = to;
}

export interface CaseInput {
  type: string;
  severity: 'low' | 'medium' | 'high';
  locationId?: number;
  orderId?: string;
  clientTxnId?: string;
  serialCode?: string;
  details?: Record<string, unknown>;
}

/** Menitipkan keputusan ke manusia, lengkap dengan konteksnya. */
export async function openCase(tx: Tx, input: CaseInput): Promise<void> {
  await tx.query(
    `INSERT INTO reconciliation_cases (type, severity, location_id, order_id, client_txn_id, serial_code, details)
     VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT DO NOTHING`,
    [
      input.type,
      input.severity,
      input.locationId ?? null,
      input.orderId ?? null,
      input.clientTxnId ?? null,
      input.serialCode ?? null,
      JSON.stringify(input.details ?? {}),
    ],
  );
}

export async function reserve(
  tx: Tx,
  stock: LockedStock,
  orderId: string,
  productId: number,
  picks: Pick[],
  status: 'held' | 'allocated',
): Promise<void> {
  for (const pick of picks) {
    await stock.move(productId, pick.locationId, {
      reserved: pick.qty,
      reason: 'ORDER_RESERVED',
      refType: 'order',
      refId: orderId,
    });
    await tx.query(
      'INSERT INTO reservations (order_id, product_id, location_id, qty, status) VALUES ($1, $2, $3, $4, $5)',
      [orderId, productId, pick.locationId, pick.qty, status],
    );
  }
}

export interface Displacement {
  orderId: string;
  qty: number;
  resolution: 'reallocated' | 'awaiting_stock' | 'unpaid_order_expired';
  newLocations?: string[];
}

interface Victim {
  id: number;
  orderId: string;
  qty: number;
  status: 'held' | 'allocated';
  orderStatus: OrderStatus;
  totalIdr: number;
}

/**
 * Menangani kenyataan fisik yang mendahului catatan: `unitsLeaving` unit sudah tidak
 * tersedia di lokasi ini (terjual offline, atau dikarantina), padahal mungkin sudah
 * dijanjikan ke order online.
 *
 * 1. Pilih reservasi yang mengalah: yang belum dibayar dulu, lalu yang paling baru.
 *    Pembayar paling awal dilindungi paling akhir.
 * 2. Lepaskan reservasi itu, lalu jalankan `apply` (perubahan stok fisiknya).
 * 3. Cari stok pengganti di lokasi lain, yang memesan lebih dulu dilayani lebih dulu.
 * 4. Tidak ada pengganti: order berbayar kembali ke 'paid' + kasus untuk CS,
 *    order yang belum dibayar langsung dikedaluwarsakan.
 */
export async function displaceReservations(
  tx: Tx,
  stock: LockedStock,
  options: {
    productId: number;
    locationId: number;
    unitsLeaving: number;
    cause: string;
    clientTxnId?: string;
    apply: () => Promise<void>;
  },
): Promise<Displacement[]> {
  const { productId, locationId, cause } = options;
  const shortage = options.unitsLeaving - atp(stock.get(productId, locationId));
  if (shortage <= 0) {
    await options.apply();
    return [];
  }

  // SKIP LOCKED: alur order mengunci order -> stok, sedangkan di sini stok sudah
  // terkunci. Menunggu order yang sedang diproses akan menjadi deadlock.
  const { rows } = await tx.query(
    `SELECT r.id, r.order_id AS "orderId", r.qty, r.status, o.status AS "orderStatus", o.total_idr AS "totalIdr"
     FROM reservations r JOIN orders o ON o.id = r.order_id
     WHERE r.product_id = $1 AND r.location_id = $2 AND r.status IN ('held', 'allocated')
     ORDER BY (o.status = 'created') DESC, o.created_at DESC, r.id DESC
     LIMIT $3 FOR UPDATE OF r, o SKIP LOCKED`,
    [productId, locationId, shortage],
  );

  const victims: Victim[] = [];
  let freed = 0;
  for (const victim of rows as Victim[]) {
    if (freed >= shortage) break;
    await tx.query("UPDATE reservations SET status = 'released' WHERE id = $1", [victim.id]);
    await stock.move(productId, locationId, {
      reserved: -victim.qty,
      reason: 'RESERVATION_RELEASED',
      refType: 'order',
      refId: victim.orderId,
    });
    freed += victim.qty;
    victims.push(victim);
  }
  if (freed < shortage) throw new RetryableError('reservasi sedang dipakai transaksi lain');

  await options.apply();

  const results: Displacement[] = [];
  for (const victim of victims.reverse()) {
    const { orderId, qty } = victim;
    const picks = stock.planOnline(productId, qty);
    if (picks) {
      await reserve(tx, stock, orderId, productId, picks, victim.status);
      const newLocations = picks.map((pick) => pick.locationCode);
      await note(tx, orderId, victim.orderStatus, `${cause}: ${qty} unit dialihkan ke ${newLocations.join(', ')}`);
      results.push({ orderId, qty, resolution: 'reallocated', newLocations });
      continue;
    }
    if (victim.orderStatus === 'created') {
      // Belum ada uang berpindah. Penyapu (expireHolds) yang membatalkannya, karena
      // membatalkan di sini berarti mengunci stok produk lain di luar urutan.
      await tx.query('UPDATE orders SET hold_expires_at = now() WHERE id = $1', [orderId]);
      await note(tx, orderId, victim.orderStatus, `${cause}: stok habis sebelum dibayar`);
      results.push({ orderId, qty, resolution: 'unpaid_order_expired' });
      continue;
    }
    if (victim.orderStatus === 'allocated') {
      const order: OrderRow = { id: orderId, status: victim.orderStatus, totalIdr: victim.totalIdr };
      await transitionOrder(tx, order, 'paid', `${cause}: stok hilang, menunggu alokasi ulang`);
      // Order yang sama bisa punya lebih dari satu reservasi yang tergeser.
      for (const other of victims) if (other.orderId === orderId) other.orderStatus = 'paid';
    }
    await openCase(tx, {
      type: 'PAID_ORDER_WITHOUT_STOCK',
      severity: 'high',
      locationId,
      orderId,
      clientTxnId: options.clientTxnId,
      details: { cause, qty, options: ['tunggu restock', 'ganti produk', 'refund penuh + kompensasi'] },
    });
    results.push({ orderId, qty, resolution: 'awaiting_stock' });
  }
  return results;
}

/** Catatan di riwayat order tanpa mengubah statusnya. */
export const note = (tx: Tx, orderId: string, status: OrderStatus, text: string) =>
  tx.query('INSERT INTO order_events (order_id, from_status, to_status, note) VALUES ($1, $2, $2, $3)', [
    orderId,
    status,
    text,
  ]);
