import type { Db, Tx } from '../db/pool.js';
import { withTransaction } from '../db/pool.js';
import { AppError, notFound } from '../lib/errors.js';
import { runIdempotent } from '../lib/idempotency.js';
import { reverseEarn } from './loyalty.js';
import { note, openCase } from './reservations.js';
import { isPinUsed, lockSerials, transitionSerials, type SerialRow } from './serials.js';
import { lockStock } from './stock.js';

export interface ReturnInput {
  serial: string;
  /** Tempat barang diterima kembali: gudang, hub, atau toko milik sendiri. */
  location: string;
  condition: 'SEALED' | 'OPENED' | 'DAMAGED';
  reason: string;
}

interface Sale {
  orderId: string | null;
  clientTxnId: string | null;
  unitPriceIdr: number;
  providerRef: string | null;
}

/**
 * Retur per unit. Barang, uang, dan poin berubah dalam SATU transaksi, jadi tidak ada
 * keadaan "barang sudah kembali tetapi refund-nya hilang" atau sebaliknya.
 *
 * Kondisi fisik dinilai petugas, tetapi keputusan layak jualnya tidak sepenuhnya di tangan
 * petugas: kode gosok yang pernah dipakai membuktikan segelnya sudah dibuka.
 */
export async function createReturn(db: Db, idempotencyKey: string, input: ReturnInput) {
  return withTransaction(db, (tx) =>
    runIdempotent(tx, 'returns.create', idempotencyKey, input, async () => {
      const found = await tx.query('SELECT id, type FROM locations WHERE code = $1', [input.location]);
      const location = found.rows[0] as { id: number; type: string } | undefined;
      if (!location) throw notFound(`Lokasi ${input.location}`);
      if (!['WAREHOUSE', 'HUB', 'STORE'].includes(location.type)) {
        throw new AppError(422, 'INVALID_RETURN_LOCATION', 'Retur hanya diterima di gudang, hub, atau toko milik sendiri');
      }
      const target = await tx.query('SELECT product_id FROM serials WHERE code = $1', [input.serial]);
      if (!target.rows[0]) throw notFound(`Serial ${input.serial}`);

      const stock = await lockStock(tx, [target.rows[0].product_id], [location.id]);
      const serial = (await lockSerials(tx, [input.serial])).get(input.serial)!;
      const sale = await findSale(tx, serial);

      // Unit yang ditarik (recall) tetap ditahan walau telanjur terjual dan segelnya utuh.
      const sellable = input.condition === 'SEALED' && !serial.quarantined && !(await isPinUsed(tx, serial.id));
      const disposition = sellable ? ('restocked' as const) : ('quarantined' as const);

      const { rows } = await tx.query(
        `INSERT INTO returns (serial_id, order_id, client_txn_id, location_id, condition, disposition, reason, refund_idr)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
        [serial.id, sale.orderId, sale.clientTxnId, location.id, input.condition, disposition, input.reason, sale.unitPriceIdr],
      );
      const id = rows[0].id as number;

      const ref = { refType: 'return', refId: id, locationId: location.id };
      await transitionSerials(tx, [serial], 'returned', ref);
      await transitionSerials(tx, [serial], 'in_warehouse', ref);
      // Di toko dan hub, unit yang siap jual berstatus 'distributed', sama seperti barang kiriman.
      if (location.type !== 'WAREHOUSE') await transitionSerials(tx, [serial], 'distributed', ref);
      await tx.query('UPDATE serials SET quarantined = $2 WHERE id = $1', [serial.id, !sellable]);
      await stock.move(serial.productId, location.id, {
        onHand: 1, quarantine: sellable ? 0 : 1, reason: 'CUSTOMER_RETURN', refType: 'return', refId: id,
      });

      if (sale.clientTxnId) {
        // Penjualan lamanya dilepas, supaya unit yang layak jual bisa terjual lagi di kasir.
        await tx.query(
          `UPDATE pos_transaction_items SET outcome = 'returned' WHERE client_txn_id = $1 AND serial_id = $2 AND outcome = 'sold'`,
          [sale.clientTxnId, serial.id],
        );
      } else {
        await note(tx, sale.orderId!, 'fulfilled', `Retur ${serial.code}: ${input.reason}`);
      }
      const pointsReversed = await reverseEarn(tx, serial.id);

      // Seperti pembatalan order: sistem mencatat kewajibannya, manusia yang mengirim uangnya.
      await openCase(tx, {
        type: 'REFUND_REQUIRED',
        severity: 'medium',
        locationId: location.id,
        orderId: sale.orderId ?? undefined,
        clientTxnId: sale.clientTxnId ?? undefined,
        serialCode: serial.code,
        details: { returnId: id, amountIdr: sale.unitPriceIdr, providerRef: sale.providerRef, reason: input.reason },
      });
      return { id, serial: serial.code, location: input.location, disposition, refundIdr: sale.unitPriceIdr, pointsReversed };
    }),
  );
}

/** Harga yang dikembalikan adalah harga yang dibayar, diambil dari struk atau order aslinya. */
async function findSale(tx: Tx, serial: SerialRow): Promise<Sale> {
  if (serial.status !== 'sold' && serial.status !== 'verified') {
    const previous = await tx.query('SELECT 1 FROM returns WHERE serial_id = $1 LIMIT 1', [serial.id]);
    if (previous.rowCount !== 0) throw new AppError(409, 'ALREADY_RETURNED', `Serial ${serial.code} sudah diretur`);
    throw new AppError(409, 'NOT_SOLD', `Serial ${serial.code} belum tercatat terjual. Bila baru dibeli di toko, tunggu toko sync`);
  }
  const { rows } = await tx.query(
    `SELECT o.id AS "orderId", NULL::uuid AS "clientTxnId", l.unit_price_idr AS "unitPriceIdr",
            (SELECT provider_ref FROM payments p WHERE p.order_id = o.id AND p.status = 'captured') AS "providerRef"
     FROM serials s JOIN orders o ON s.sold_ref = 'order:' || o.id
     JOIN order_lines l ON l.order_id = o.id AND l.product_id = s.product_id WHERE s.id = $1
     UNION ALL
     SELECT NULL, i.client_txn_id, i.unit_price_idr,
            (SELECT provider_ref FROM payments p WHERE p.client_txn_id = i.client_txn_id)
     FROM serials s JOIN pos_transaction_items i ON i.serial_id = s.id AND i.outcome = 'sold'
      AND s.sold_ref = 'pos:' || i.client_txn_id WHERE s.id = $1`,
    [serial.id],
  );
  if (!rows[0]) {
    throw new AppError(409, 'SALE_NOT_OURS', 'Unit ini dibeli di kanal lain (Indomaret/distributor); retur lewat tempat membelinya');
  }
  return rows[0] as Sale;
}
