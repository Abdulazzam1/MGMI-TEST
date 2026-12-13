import { config } from '../config.js';
import type { Tx } from '../db/pool.js';

export interface StockRow {
  productId: number;
  locationId: number;
  locationCode: string;
  onHand: number;
  reserved: number;
  quarantine: number;
  onlineBuffer: number;
  /** Boleh memenuhi order online SEKARANG: kanal online aktif dan (untuk toko) POS-nya tersambung. */
  servesOnline: boolean;
  priority: number;
}

export interface Movement {
  onHand?: number;
  reserved?: number;
  quarantine?: number;
  reason:
    | 'WAREHOUSE_RECEIPT'
    | 'TRANSFER_OUT'
    | 'TRANSFER_IN'
    | 'ORDER_RESERVED'
    | 'RESERVATION_RELEASED'
    | 'ORDER_FULFILLED'
    | 'POS_SALE'
    | 'INFERRED_SALE'
    | 'CUSTOMER_RETURN'
    | 'QUARANTINE'
    | 'QUARANTINE_RELEASED';
  refType: string;
  refId: string | number;
  occurredAt?: Date;
}

export interface Pick {
  locationId: number;
  locationCode: string;
  qty: number;
}

/** Available-to-Promise/Purchase: unit fisik yang belum dijanjikan dan tidak bermasalah. */
export const atp = (row: { onHand: number; reserved: number; quarantine: number }) =>
  row.onHand - row.reserved - row.quarantine;

/** ATP yang boleh dilihat kanal online. */
export const onlineAtp = (row: StockRow) => (row.servesOnline ? Math.max(0, atp(row) - row.onlineBuffer) : 0);

/**
 * Baris stok yang sedang dikunci (FOR UPDATE) oleh transaksi ini. Selama objek ini
 * hidup tidak ada transaksi lain yang bisa mengubah angkanya, jadi "cek lalu ubah"
 * aman dilakukan di memori.
 */
export class LockedStock {
  constructor(
    private readonly tx: Tx,
    private readonly rows: StockRow[],
  ) {}

  get(productId: number, locationId: number): StockRow {
    const row = this.rows.find((r) => r.productId === productId && r.locationId === locationId);
    if (!row) throw new Error(`Baris stok produk ${productId} lokasi ${locationId} belum dikunci`);
    return row;
  }

  has(productId: number, locationId: number): boolean {
    return this.rows.some((r) => r.productId === productId && r.locationId === locationId);
  }

  /** Mengubah stok dan menulis ledger sekaligus; tidak ada jalan lain untuk mengubah stok. */
  async move(productId: number, locationId: number, movement: Movement): Promise<void> {
    const { onHand = 0, reserved = 0, quarantine = 0, reason, refType, refId, occurredAt } = movement;
    const row = this.get(productId, locationId);
    await this.tx.query(
      `UPDATE stock_levels SET on_hand = on_hand + $3, reserved = reserved + $4, quarantine = quarantine + $5
       WHERE product_id = $1 AND location_id = $2`,
      [productId, locationId, onHand, reserved, quarantine],
    );
    await this.tx.query(
      `INSERT INTO stock_ledger (product_id, location_id, delta_on_hand, delta_reserved, delta_quarantine,
                                 reason, ref_type, ref_id, occurred_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, coalesce($9, now()))`,
      [productId, locationId, onHand, reserved, quarantine, reason, refType, String(refId), occurredAt ?? null],
    );
    row.onHand += onHand;
    row.reserved += reserved;
    row.quarantine += quarantine;
  }

  /**
   * Memilih lokasi sumber untuk order online. Satu lokasi yang sanggup memenuhi
   * semuanya lebih disukai (satu paket, satu ongkir); bila tidak ada, dipecah.
   * Mengembalikan null bila total stok tidak cukup: tidak pernah memenuhi sebagian.
   */
  planOnline(productId: number, qty: number): Pick[] | null {
    const candidates = this.rows
      .filter((row) => row.productId === productId && onlineAtp(row) > 0)
      .sort((a, b) => a.priority - b.priority || a.locationId - b.locationId);
    const single = candidates.find((row) => onlineAtp(row) >= qty);
    if (single) return [{ locationId: single.locationId, locationCode: single.locationCode, qty }];

    const picks: Pick[] = [];
    let remaining = qty;
    for (const row of candidates) {
      const take = Math.min(remaining, onlineAtp(row));
      picks.push({ locationId: row.locationId, locationCode: row.locationCode, qty: take });
      remaining -= take;
      if (remaining === 0) return picks;
    }
    return null;
  }
}

/**
 * Mengunci baris stok untuk produk-produk ini: semua lokasi yang melayani online,
 * ditambah `extraLocationIds`. Urutan kunci selalu (product_id, location_id) sehingga
 * dua transaksi yang menyentuh produk sama tidak saling mengunci silang.
 */
export async function lockStock(tx: Tx, productIds: number[], extraLocationIds: number[] = []): Promise<LockedStock> {
  // Baris yang belum ada tidak bisa dikunci, jadi pastikan ada lebih dulu.
  await tx.query(
    `INSERT INTO stock_levels (product_id, location_id)
     SELECT p, l FROM unnest($1::bigint[]) p CROSS JOIN unnest($2::bigint[]) l
     ORDER BY p, l ON CONFLICT DO NOTHING`,
    [productIds, extraLocationIds],
  );
  const { rows } = await tx.query(
    `SELECT s.product_id AS "productId", s.location_id AS "locationId", l.code AS "locationCode",
            s.on_hand AS "onHand", s.reserved, s.quarantine, s.online_buffer AS "onlineBuffer",
            l.fulfillment_priority AS priority,
            l.sells_online AND (l.type <> 'STORE'
              OR coalesce(l.last_heartbeat_at > now() - make_interval(mins => $3::int), false)) AS "servesOnline"
     FROM stock_levels s JOIN locations l ON l.id = s.location_id
     WHERE s.product_id = ANY($1) AND (l.sells_online OR l.id = ANY($2))
     ORDER BY s.product_id, s.location_id
     FOR UPDATE OF s`,
    [productIds, extraLocationIds, config.storeOfflineAfterMinutes],
  );
  return new LockedStock(tx, rows as StockRow[]);
}
