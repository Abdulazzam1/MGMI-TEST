import type { Db, Tx } from '../db/pool.js';
import { withTransaction } from '../db/pool.js';
import { assertSerialTransition, type SerialStatus } from '../domain/serial-state.js';
import { newSerialCode, qrPayload, scratchPin } from '../lib/crypto.js';
import { AppError, notFound, RetryableError } from '../lib/errors.js';
import { displaceReservations } from './reservations.js';
import { atp, lockStock } from './stock.js';

export interface SerialRow {
  id: number;
  code: string;
  productId: number;
  cartonId: number;
  status: SerialStatus;
  locationId: number | null;
  quarantined: boolean;
  verifiedDeviceId: string | null;
}

const SERIAL_COLUMNS = `s.id, s.code, s.product_id AS "productId", s.carton_id AS "cartonId", s.status,
  s.current_location_id AS "locationId", s.quarantined, s.verified_device_id AS "verifiedDeviceId"`;

/** Mengunci serial berurutan id, supaya dua transaksi tidak saling menunggu. */
export async function lockSerials(tx: Tx, codes: string[]): Promise<Map<string, SerialRow>> {
  const { rows } = await tx.query(
    `SELECT ${SERIAL_COLUMNS} FROM serials s WHERE s.code = ANY($1) ORDER BY s.id FOR UPDATE`,
    [codes],
  );
  return new Map((rows as SerialRow[]).map((row) => [row.code, row]));
}

export interface TransitionContext {
  refType: string;
  refId: string | number;
  locationId?: number;
  occurredAt?: Date;
  soldChannel?: string;
  verifiedDeviceId?: string;
}

/**
 * Satu-satunya jalan mengubah status serial. Pemanggil wajib sudah mengunci
 * baris-baris ini. `WHERE status = from` adalah pengaman optimistik: bila ada jalur
 * kode yang lupa mengunci, jumlah baris tidak cocok dan transaksi dibatalkan.
 */
export async function transitionSerials(
  tx: Tx,
  serials: SerialRow[],
  to: SerialStatus,
  context: TransitionContext,
): Promise<void> {
  if (serials.length === 0) return;
  const from = serials[0]!.status;
  for (const serial of serials) {
    if (serial.status !== from) throw new Error('transitionSerials menerima campuran status');
    assertSerialTransition(serial.code, serial.status, to);
  }
  const ids = serials.map((serial) => serial.id);
  const occurredAt = context.occurredAt ?? new Date();
  const updated = await tx.query(
    `UPDATE serials SET
       status              = $2::serial_status,
       current_location_id = coalesce($4, current_location_id),
       -- Retur mengosongkan jejak penjualannya di sini; riwayatnya tetap di serial_events dan returns.
       sold_at             = CASE $2 WHEN 'sold' THEN $5::timestamptz WHEN 'returned' THEN NULL ELSE sold_at END,
       sold_channel        = CASE $2 WHEN 'sold' THEN $6 WHEN 'returned' THEN NULL ELSE sold_channel END,
       sold_ref            = CASE $2 WHEN 'sold' THEN $7 WHEN 'returned' THEN NULL ELSE sold_ref END,
       verified_at         = CASE $2 WHEN 'verified' THEN $5::timestamptz WHEN 'returned' THEN NULL ELSE verified_at END,
       verified_device_id  = CASE $2 WHEN 'verified' THEN $8 WHEN 'returned' THEN NULL ELSE verified_device_id END
     WHERE id = ANY($1) AND status = $3::serial_status`,
    [
      ids,
      to,
      from,
      context.locationId ?? null,
      occurredAt,
      context.soldChannel ?? null,
      `${context.refType}:${context.refId}`,
      context.verifiedDeviceId ?? null,
    ],
  );
  if (updated.rowCount !== ids.length) {
    throw new AppError(409, 'SERIAL_CHANGED', 'Status serial berubah oleh proses lain, silakan ulangi');
  }
  await recordSerialEvents(tx, serials, to, { ...context, occurredAt });
  for (const serial of serials) {
    serial.status = to;
    serial.locationId = context.locationId ?? serial.locationId;
  }
}

async function recordSerialEvents(tx: Tx, serials: SerialRow[], to: SerialStatus, context: TransitionContext) {
  await tx.query(
    `INSERT INTO serial_events (serial_id, from_status, to_status, location_id, ref_type, ref_id, occurred_at)
     SELECT id, $2::serial_status, $3::serial_status, current_location_id, $4, $5, $6
     FROM serials WHERE id = ANY($1)`,
    [
      serials.map((serial) => serial.id),
      serials[0]!.status,
      to,
      context.refType,
      String(context.refId),
      context.occurredAt ?? new Date(),
    ],
  );
}

// ------------------------------------------------------------ Produksi & logistik --

export interface ProduceInput {
  batchNo: string;
  sku: string;
  producedOn: string;
  expiresOn: string;
  pallets: number;
  cartonsPerPallet: number;
  unitsPerCarton: number;
}

/** Nomor SSCC 18 digit standar GS1; digit terakhir adalah check digit modulo-10. */
function sscc(sequence: number): string {
  const body = `0899${String(sequence).padStart(13, '0')}`; // 899 = prefiks GS1 Indonesia
  const sum = [...body].reduce((total, digit, i) => total + Number(digit) * (i % 2 === 0 ? 3 : 1), 0);
  return body + ((10 - (sum % 10)) % 10);
}

/**
 * Membuat batch lengkap dengan hierarki pallet -> karton -> unit, dan mengembalikan
 * data label untuk percetakan. PIN hanya muncul di sini: database tidak menyimpannya.
 */
export async function produceBatch(db: Db, input: ProduceInput) {
  return withTransaction(db, async (tx) => {
    const product = await tx.query('SELECT id FROM products WHERE sku = $1', [input.sku]);
    if (!product.rows[0]) throw notFound(`SKU ${input.sku}`);
    const productId = product.rows[0].id as number;
    const batch = await tx.query(
      `INSERT INTO batches (batch_no, product_id, produced_on, expires_on) VALUES ($1, $2, $3, $4)
       ON CONFLICT (batch_no) DO NOTHING RETURNING id`,
      [input.batchNo, productId, input.producedOn, input.expiresOn],
    );
    if (!batch.rows[0]) throw new AppError(409, 'BATCH_EXISTS', `Batch ${input.batchNo} sudah pernah dibuat`);
    const batchId = batch.rows[0].id as number;

    const newSscc = async () => {
      const { rows } = await tx.query("SELECT nextval('sscc_seq') AS n");
      return sscc(rows[0].n as number);
    };

    const pallets = [];
    for (let p = 0; p < input.pallets; p++) {
      const palletSscc = await newSscc();
      const pallet = await tx.query('INSERT INTO pallets (sscc, batch_id) VALUES ($1, $2) RETURNING id', [palletSscc, batchId]);
      const cartons = [];
      for (let c = 0; c < input.cartonsPerPallet; c++) {
        const cartonSscc = await newSscc();
        const carton = await tx.query('INSERT INTO cartons (sscc, pallet_id) VALUES ($1, $2) RETURNING id', [
          cartonSscc,
          pallet.rows[0].id,
        ]);
        const codes = Array.from({ length: input.unitsPerCarton }, newSerialCode);
        await tx.query(
          `WITH born AS (
             INSERT INTO serials (code, product_id, batch_id, carton_id)
             SELECT code, $2, $3, $4 FROM unnest($1::text[]) AS code RETURNING id)
           INSERT INTO serial_events (serial_id, to_status, ref_type, ref_id)
           SELECT id, 'produced', 'batch', $5 FROM born`,
          [codes, productId, batchId, carton.rows[0].id, input.batchNo],
        );
        cartons.push({
          sscc: cartonSscc,
          units: codes.map((code) => ({ code, qr: qrPayload(code), pin: scratchPin(code) })),
        });
      }
      pallets.push({ sscc: palletSscc, cartons });
    }
    return { batchNo: input.batchNo, sku: input.sku, pallets };
  });
}

async function findLocation(tx: Tx, code: string): Promise<{ id: number; type: string }> {
  const { rows } = await tx.query('SELECT id, type FROM locations WHERE code = $1', [code]);
  if (!rows[0]) throw notFound(`Lokasi ${code}`);
  return rows[0];
}

/** Penerimaan di gudang cukup memindai satu label pallet; semua unit di dalamnya ikut masuk. */
export async function receivePallet(db: Db, palletSscc: string, locationCode: string) {
  return withTransaction(db, async (tx) => {
    const location = await findLocation(tx, locationCode);
    if (location.type !== 'WAREHOUSE') {
      throw new AppError(422, 'NOT_A_WAREHOUSE', 'Produk dari pabrik harus diterima di gudang pusat lebih dulu');
    }
    const product = await tx.query(
      'SELECT b.product_id FROM pallets p JOIN batches b ON b.id = p.batch_id WHERE p.sscc = $1',
      [palletSscc],
    );
    if (!product.rows[0]) throw notFound(`Pallet ${palletSscc}`);
    const productId = product.rows[0].product_id as number;

    const stock = await lockStock(tx, [productId], [location.id]);
    const { rows } = await tx.query(
      `SELECT ${SERIAL_COLUMNS} FROM serials s
       JOIN cartons c ON c.id = s.carton_id JOIN pallets p ON p.id = c.pallet_id
       WHERE p.sscc = $1 ORDER BY s.id FOR UPDATE OF s`,
      [palletSscc],
    );
    const serials = rows as SerialRow[];
    if (serials.some((serial) => serial.status !== 'produced')) {
      throw new AppError(409, 'PALLET_ALREADY_RECEIVED', `Pallet ${palletSscc} sudah pernah diterima`);
    }
    const ref = { refType: 'receipt', refId: palletSscc };
    await transitionSerials(tx, serials, 'in_warehouse', { ...ref, locationId: location.id });
    await stock.move(productId, location.id, { onHand: serials.length, reason: 'WAREHOUSE_RECEIPT', ...ref });
    return { palletSscc, location: locationCode, unitsReceived: serials.length };
  });
}

export interface ShipInput {
  shipmentNo: string;
  from: string;
  to: string;
  palletSsccs?: string[];
  cartonSsccs?: string[];
}

/**
 * Distribusi di level karton/pallet. Inilah momen yang mengikat setiap unit ke
 * penerimanya; tanpa catatan ini kebocoran wilayah tidak bisa dibuktikan.
 */
export async function shipCartons(db: Db, input: ShipInput) {
  return withTransaction(db, async (tx) => {
    const from = await findLocation(tx, input.from);
    const to = await findLocation(tx, input.to);
    if (to.type === 'WAREHOUSE') throw new AppError(422, 'INVALID_DESTINATION', 'Tujuan distribusi tidak boleh gudang pusat');

    const { rows: cartons } = await tx.query(
      `SELECT c.id, c.sscc, b.product_id AS "productId"
       FROM cartons c JOIN pallets p ON p.id = c.pallet_id JOIN batches b ON b.id = p.batch_id
       WHERE c.sscc = ANY($1) OR p.sscc = ANY($2)`,
      [input.cartonSsccs ?? [], input.palletSsccs ?? []],
    );
    if (cartons.length === 0) throw notFound('Karton/pallet');

    const shipment = await tx.query(
      `INSERT INTO shipments (shipment_no, from_location_id, to_location_id) VALUES ($1, $2, $3)
       ON CONFLICT (shipment_no) DO NOTHING RETURNING id`,
      [input.shipmentNo, from.id, to.id],
    );
    if (!shipment.rows[0]) throw new AppError(409, 'SHIPMENT_EXISTS', `Pengiriman ${input.shipmentNo} sudah tercatat`);
    const cartonIds = cartons.map((carton) => carton.id as number);
    await tx.query('INSERT INTO shipment_cartons (shipment_id, carton_id) SELECT $1, unnest($2::bigint[])', [
      shipment.rows[0].id,
      cartonIds,
    ]);

    const productIds = [...new Set(cartons.map((carton) => carton.productId as number))];
    const stock = await lockStock(tx, productIds, [from.id, to.id]);
    const { rows } = await tx.query(
      `SELECT ${SERIAL_COLUMNS} FROM serials s WHERE s.carton_id = ANY($1) ORDER BY s.id FOR UPDATE`,
      [cartonIds],
    );
    const serials = rows as SerialRow[];
    const notShippable = serials.filter(
      (s) => s.locationId !== from.id || s.quarantined || !['in_warehouse', 'distributed'].includes(s.status),
    );
    if (notShippable.length > 0) {
      throw new AppError(409, 'CARTON_NOT_INTACT', 'Ada unit yang tidak berada di lokasi asal, dikarantina, atau sudah terjual', {
        serials: notShippable.slice(0, 10).map((s) => ({ code: s.code, status: s.status, quarantined: s.quarantined })),
      });
    }

    const ref = { refType: 'shipment', refId: input.shipmentNo };
    for (const productId of productIds) {
      const qty = serials.filter((serial) => serial.productId === productId).length;
      const available = atp(stock.get(productId, from.id));
      if (available < qty) {
        throw new AppError(409, 'STOCK_RESERVED', 'Sebagian stok di lokasi asal sudah dijanjikan ke order', { available, qty });
      }
      await stock.move(productId, from.id, { onHand: -qty, reason: 'TRANSFER_OUT', ...ref });
      await stock.move(productId, to.id, { onHand: qty, reason: 'TRANSFER_IN', ...ref });
    }

    await transitionSerials(
      tx,
      serials.filter((serial) => serial.status === 'in_warehouse'),
      'distributed',
      { ...ref, locationId: to.id },
    );
    // Hub -> toko: statusnya tetap 'distributed', hanya penguasaannya yang berpindah.
    const moved = serials.filter((serial) => serial.locationId !== to.id);
    if (moved.length > 0) {
      await tx.query('UPDATE serials SET current_location_id = $2 WHERE id = ANY($1)', [moved.map((s) => s.id), to.id]);
      await recordSerialEvents(tx, moved, 'distributed', { ...ref, locationId: to.id });
    }
    return { shipmentNo: input.shipmentNo, cartons: cartons.length, units: serials.length };
  });
}

/** Menahan atau melepas unit bermasalah (rusak, QC, recall). */
export async function setQuarantine(db: Db, codes: string[], quarantined: boolean, reason: string) {
  return withTransaction(db, async (tx) => {
    const { rows: targets } = await tx.query(
      'SELECT DISTINCT product_id, current_location_id FROM serials WHERE code = ANY($1) AND current_location_id IS NOT NULL',
      [codes],
    );
    const stock = await lockStock(
      tx,
      [...new Set(targets.map((t) => t.product_id as number))],
      [...new Set(targets.map((t) => t.current_location_id as number))],
    );
    const serials = await lockSerials(tx, codes);
    const changed: string[] = [];
    const skipped: string[] = [];
    for (const code of new Set(codes)) {
      const serial = serials.get(code);
      const inStock = serial && serial.locationId !== null && ['in_warehouse', 'distributed'].includes(serial.status);
      // Unit retur yang kode gosoknya sudah terpakai tidak pernah boleh kembali ke rak.
      const neverSellable = !quarantined && serial && (await wasReturnedOpened(tx, serial.id));
      if (!inStock || serial.quarantined === quarantined || neverSellable) {
        skipped.push(code);
        continue;
      }
      if (!stock.has(serial.productId, serial.locationId!)) throw new RetryableError('serial berpindah lokasi');
      const ref = { refType: 'quarantine', refId: code };
      if (quarantined) {
        // Unit yang ditahan mungkin sudah dijanjikan ke order; pindahkan dulu janjinya.
        await displaceReservations(tx, stock, {
          productId: serial.productId,
          locationId: serial.locationId!,
          unitsLeaving: 1,
          cause: 'QUARANTINE',
          apply: () =>
            stock.move(serial.productId, serial.locationId!, { quarantine: 1, reason: 'QUARANTINE', ...ref }),
        });
      } else {
        await stock.move(serial.productId, serial.locationId!, { quarantine: -1, reason: 'QUARANTINE_RELEASED', ...ref });
      }
      await tx.query('UPDATE serials SET quarantined = $2 WHERE id = $1', [serial.id, quarantined]);
      changed.push(code);
    }
    return { quarantined, reason, changed, skipped };
  });
}

/** Kode gosok yang benar hanya bisa diketahui dengan membuka segel. */
export async function isPinUsed(tx: Tx, serialId: number): Promise<boolean> {
  const { rowCount } = await tx.query("SELECT 1 FROM scans WHERE serial_id = $1 AND pin_result = 'ok' LIMIT 1", [serialId]);
  return rowCount !== 0;
}

async function wasReturnedOpened(tx: Tx, serialId: number): Promise<boolean> {
  const { rowCount } = await tx.query('SELECT 1 FROM returns WHERE serial_id = $1 LIMIT 1', [serialId]);
  return rowCount !== 0 && (await isPinUsed(tx, serialId));
}

/** Silsilah lengkap satu unit: dari karton/pallet/batch sampai setiap perpindahannya. */
export async function traceSerial(db: Db, code: string) {
  const { rows } = await db.query(
    `SELECT s.code, s.status, s.quarantined, pr.sku, b.batch_no AS "batchNo", b.expires_on AS "expiresOn",
            c.sscc AS "cartonSscc", p.sscc AS "palletSscc", l.code AS "lastLocation", l.type AS "lastLocationType",
            s.sold_channel AS "soldChannel", s.sold_ref AS "soldRef"
     FROM serials s
     JOIN products pr ON pr.id = s.product_id JOIN batches b ON b.id = s.batch_id
     JOIN cartons c ON c.id = s.carton_id JOIN pallets p ON p.id = c.pallet_id
     LEFT JOIN locations l ON l.id = s.current_location_id
     WHERE s.code = $1`,
    [code],
  );
  if (!rows[0]) throw notFound(`Serial ${code}`);
  const events = await db.query(
    `SELECT e.from_status AS "from", e.to_status AS "to", l.code AS location, e.ref_type AS "refType",
            e.ref_id AS "refId", e.occurred_at AS "occurredAt", e.recorded_at AS "recordedAt"
     FROM serial_events e JOIN serials s ON s.id = e.serial_id LEFT JOIN locations l ON l.id = e.location_id
     WHERE s.code = $1 ORDER BY e.id`,
    [code],
  );
  return { ...rows[0], history: events.rows };
}
