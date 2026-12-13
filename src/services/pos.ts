import { config } from '../config.js';
import type { Db, Tx } from '../db/pool.js';
import { withTransaction } from '../db/pool.js';
import { parseQr, payloadHash } from '../lib/crypto.js';
import { AppError, notFound, RetryableError } from '../lib/errors.js';
import { settleClaims } from './loyalty.js';
import { displaceReservations, openCase, type CaseInput, type Displacement } from './reservations.js';
import { lockSerials, transitionSerials, type SerialRow } from './serials.js';
import { lockStock } from './stock.js';
import { settlePendingOwnerScan } from './verification.js';

export interface PosTransaction {
  /** UUID yang dibuat perangkat saat struk dicetak, sebelum ada koneksi. */
  clientTxnId: string;
  occurredAt: string;
  cashierRef: string;
  payment: { method: string; providerRef?: string };
  items: { barcode: string; serial: string; unitPriceIdr: number }[];
}

export interface SyncResult {
  clientTxnId: string;
  /**
   * applied / duplicate / needs_review : server sudah menyimpannya, hapus dari antrean.
   * retry                              : belum tersimpan, kirim lagi nanti.
   */
  status: 'applied' | 'duplicate' | 'needs_review' | 'retry';
  unitsSold: number;
  issues: { type: string; serial?: string }[];
  displacedOrders: Displacement[];
}

interface Store {
  id: number;
  code: string;
}

async function findStore(db: Db, code: string): Promise<Store> {
  const { rows } = await db.query("SELECT id, code FROM locations WHERE code = $1 AND type = 'STORE'", [code]);
  if (!rows[0]) throw notFound(`Toko ${code}`);
  return rows[0] as Store;
}

/**
 * Menerima antrean transaksi dari kasir yang baru kembali online.
 *
 * Tiap transaksi punya transaksi database sendiri: satu struk bermasalah tidak
 * menahan ratusan struk lain. Aman dikirim ulang kapan pun, sebagian atau seluruhnya.
 */
export async function syncPos(db: Db, storeCode: string, deviceId: string, transactions: PosTransaction[]) {
  const store = await findStore(db, storeCode);
  const results: SyncResult[] = [];
  // Urut waktu kejadian, supaya konflik antarstruk diputuskan sesuai urutan nyatanya.
  for (const txn of [...transactions].sort((a, b) => Date.parse(a.occurredAt) - Date.parse(b.occurredAt))) {
    try {
      results.push(await withTransaction(db, (tx) => applyTransaction(tx, store, deviceId, txn)));
    } catch (error) {
      console.error(`Sync POS ${txn.clientTxnId} gagal:`, error);
      results.push({ clientTxnId: txn.clientTxnId, status: 'retry', unitsSold: 0, issues: [], displacedOrders: [] });
    }
  }
  return { store: storeCode, results };
}

async function applyTransaction(tx: Tx, store: Store, deviceId: string, txn: PosTransaction): Promise<SyncResult> {
  const { clientTxnId } = txn;
  const hash = payloadHash(txn);
  const totalIdr = txn.items.reduce((total, item) => total + item.unitPriceIdr, 0);
  const now = new Date();
  // Jam perangkat yang terlalu maju tidak boleh menciptakan penjualan di masa depan.
  const soldAt = new Date(Math.min(Date.parse(txn.occurredAt), now.getTime()));

  // Gerbang idempotensi. Pengiriman kembar yang bersamaan menunggu di sini sampai
  // yang pertama selesai, lalu jatuh ke jalur duplikat.
  const gate = await tx.query(
    `INSERT INTO pos_transactions (client_txn_id, location_id, device_id, cashier_ref, payload_hash, total_idr, occurred_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT DO NOTHING`,
    [clientTxnId, store.id, deviceId, txn.cashierRef, hash, totalIdr, soldAt],
  );
  if (gate.rowCount === 0) return replay(tx, store, txn, hash);

  const issues: SyncResult['issues'] = [];
  const displacedOrders: Displacement[] = [];
  const report = async (type: string, severity: CaseInput['severity'], serial?: string, details = {}) => {
    issues.push({ type, ...(serial && { serial }) });
    await openCase(tx, { type, severity, locationId: store.id, clientTxnId, serialCode: serial, details });
  };

  // Server hanya MENCATAT pembayaran yang sudah terjadi di kasir, tidak pernah menagih.
  const providerRef = txn.payment.providerRef ?? `${txn.payment.method}:${clientTxnId}`;
  const payment = await tx.query(
    `INSERT INTO payments (client_txn_id, method, provider_ref, amount_idr, status)
     VALUES ($1, $2, $3, $4, 'captured') ON CONFLICT (provider_ref) DO NOTHING`,
    [clientTxnId, txn.payment.method, providerRef, totalIdr],
  );
  if (payment.rowCount === 0) {
    await report('PAYMENT_REF_REUSED', 'high', undefined, { providerRef, totalIdr });
  }

  // Tentukan dulu stok mana yang perlu dikunci, baru kunci stok -> serial.
  const codes = txn.items.map((item) => item.serial);
  const { rows: targets } = await tx.query(
    `SELECT DISTINCT product_id, current_location_id FROM serials WHERE code = ANY($1) AND current_location_id IS NOT NULL`,
    [codes],
  );
  const stock = await lockStock(
    tx,
    [...new Set(targets.map((target) => target.product_id as number))],
    [...new Set([store.id, ...targets.map((target) => target.current_location_id as number)])],
  );
  const serials = await lockSerials(tx, codes);

  let unitsSold = 0;
  for (const [index, item] of txn.items.entries()) {
    const serial = serials.get(item.serial);
    const outcome = await sellUnit(serial, item);
    if (outcome === 'sold') unitsSold++;
    await tx.query(
      `INSERT INTO pos_transaction_items (client_txn_id, line_no, barcode, serial_code, serial_id, unit_price_idr, outcome)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [clientTxnId, index + 1, item.barcode, item.serial, serial?.id ?? null, item.unitPriceIdr, outcome],
    );
  }

  const result: SyncResult = {
    clientTxnId,
    status: issues.length > 0 ? 'needs_review' : 'applied',
    unitsSold,
    issues,
    displacedOrders,
  };
  await tx.query('UPDATE pos_transactions SET result = $2 WHERE client_txn_id = $1', [clientTxnId, JSON.stringify(result)]);
  return result;

  /**
   * Barang dan uang sudah berpindah tangan di toko, jadi penjualan adalah FAKTA yang
   * dicatat, bukan permintaan yang bisa ditolak. Yang janggal dicatat + dibuatkan kasus.
   */
  async function sellUnit(serial: SerialRow | undefined, item: PosTransaction['items'][number]) {
    if (!serial) {
      await report('UNKNOWN_SERIAL', 'high', item.serial, { barcode: item.barcode });
      return 'unknown_serial';
    }
    if (serial.status === 'sold' || serial.status === 'verified' || (await returnedAfter(tx, serial.id, soldAt))) {
      // Unit fisik yang sama tidak mungkin terjual dua kali. Stok tidak dipotong lagi;
      // pelanggan mungkin tertagih dua kali, dan itu yang harus diperiksa manusia.
      await report('SERIAL_ALREADY_SOLD', 'high', serial.code, { unitPriceIdr: item.unitPriceIdr });
      return 'already_sold';
    }
    if (serial.status === 'produced' || serial.locationId === null) {
      await report('UNIT_NEVER_RECEIVED', 'high', serial.code);
      return 'not_received';
    }
    const locationId = serial.locationId;
    if (!stock.has(serial.productId, locationId)) throw new RetryableError('serial berpindah lokasi');

    if (locationId !== store.id) {
      // Barangnya nyata ada di toko ini, jadi catatan pengirimannya yang terlewat.
      // Stok dipotong di lokasi yang tercatat, karena di sanalah unit ini terhitung.
      await report('SERIAL_LOCATION_MISMATCH', 'medium', serial.code, { recordedLocationId: locationId });
    }
    const product = await tx.query('SELECT barcode, price_idr FROM products WHERE id = $1', [serial.productId]);
    if (product.rows[0].barcode !== item.barcode) {
      await report('BARCODE_SERIAL_MISMATCH', 'medium', serial.code, { scanned: item.barcode, actual: product.rows[0].barcode });
    }

    const ref = { refType: 'pos', refId: clientTxnId, occurredAt: soldAt };
    if (serial.quarantined) {
      await report('QUARANTINED_UNIT_SOLD', 'high', serial.code, { action: 'hubungi pembeli, tarik produk' });
      await stock.move(serial.productId, locationId, { onHand: -1, quarantine: -1, reason: 'POS_SALE', ...ref });
    } else {
      displacedOrders.push(
        ...(await displaceReservations(tx, stock, {
          productId: serial.productId,
          locationId,
          unitsLeaving: 1,
          cause: `POS offline ${store.code}`,
          clientTxnId,
          apply: () => stock.move(serial.productId, locationId, { onHand: -1, reason: 'POS_SALE', ...ref }),
        })),
      );
    }
    if (serial.status === 'in_warehouse') await transitionSerials(tx, [serial], 'distributed', { ...ref, locationId: store.id });
    await transitionSerials(tx, [serial], 'sold', { ...ref, locationId: store.id, soldChannel: 'POS' });
    await settleClaims(tx, serial, await settlePendingOwnerScan(tx, serial, soldAt));
    return 'sold';
  }
}

/**
 * Struk yang lebih tua daripada returnya pasti menceritakan penjualan yang sudah
 * dikembalikan (misalnya antrean tablet kedua yang baru tersambung), bukan penjualan baru.
 */
async function returnedAfter(tx: Tx, serialId: number, soldAt: Date): Promise<boolean> {
  const { rowCount } = await tx.query(
    'SELECT 1 FROM returns WHERE serial_id = $1 AND returned_at > $2::timestamptz + make_interval(mins => $3::int) LIMIT 1',
    [serialId, soldAt, config.clockSkewMinutes],
  );
  return rowCount !== 0;
}

async function replay(tx: Tx, store: Store, txn: PosTransaction, hash: string): Promise<SyncResult> {
  const { rows } = await tx.query('SELECT payload_hash, result FROM pos_transactions WHERE client_txn_id = $1', [txn.clientTxnId]);
  const stored = rows[0] as { payload_hash: string; result: SyncResult };
  if (stored.payload_hash === hash) return { ...stored.result, status: 'duplicate' };
  // ID sama, isi berbeda: yang pertama berlaku, yang kedua disimpan sebagai bukti.
  await openCase(tx, {
    type: 'TXN_PAYLOAD_CHANGED',
    severity: 'high',
    locationId: store.id,
    clientTxnId: txn.clientTxnId,
    details: { received: txn },
  });
  return {
    clientTxnId: txn.clientTxnId,
    status: 'needs_review',
    unitsSold: 0,
    issues: [{ type: 'TXN_PAYLOAD_CHANGED' }],
    displacedOrders: [],
  };
}

/**
 * POS mengirim ini tiap menit. Toko baru dianggap online (dan stoknya dibuka lagi untuk
 * order online) setelah antreannya KOSONG, karena sebelum itu angka stok server masih basi.
 */
export async function heartbeat(db: Db, storeCode: string, pendingTransactions: number) {
  const store = await findStore(db, storeCode);
  if (pendingTransactions === 0) {
    await db.query('UPDATE locations SET last_heartbeat_at = now() WHERE id = $1', [store.id]);
  }
  return { store: storeCode, servesOnline: pendingTransactions === 0 };
}

/** Bekal kasir untuk bekerja tanpa internet: daftar unit yang sah dijual di toko ini. */
export async function offlineSnapshot(db: Db, storeCode: string) {
  const store = await findStore(db, storeCode);
  const { rows } = await db.query(
    `SELECT s.code AS serial, p.barcode, p.sku, p.name, p.price_idr AS "priceIdr", b.expires_on AS "expiresOn"
     FROM serials s JOIN products p ON p.id = s.product_id JOIN batches b ON b.id = s.batch_id
     WHERE s.current_location_id = $1 AND s.status = 'distributed' AND NOT s.quarantined ORDER BY b.expires_on, s.id`,
    [store.id],
  );
  return { store: storeCode, generatedAt: new Date().toISOString(), units: rows };
}

/** Pemeriksaan saat kasir memindai barcode + hologram selagi online. */
export async function validateUnit(db: Db, storeCode: string, barcode: string, qr: string) {
  const store = await findStore(db, storeCode);
  const code = parseQr(qr);
  if (!code) throw new AppError(422, 'INVALID_HOLOGRAM', 'Hologram tidak sah. Jangan dijual, pisahkan unitnya');
  const { rows } = await db.query(
    `SELECT s.status, s.quarantined, s.current_location_id, p.barcode, p.sku, p.name, p.price_idr AS "priceIdr"
     FROM serials s JOIN products p ON p.id = s.product_id WHERE s.code = $1`,
    [code],
  );
  const unit = rows[0];
  if (!unit) throw new AppError(422, 'INVALID_HOLOGRAM', 'Hologram tidak terdaftar. Jangan dijual, pisahkan unitnya');
  const problem =
    unit.barcode !== barcode ? 'Barcode tidak cocok dengan hologram'
    : unit.quarantined ? 'Unit sedang dikarantina'
    : unit.status !== 'distributed' ? `Unit berstatus ${unit.status}, tidak bisa dijual`
    : unit.current_location_id !== store.id ? 'Unit ini tercatat di lokasi lain'
    : null;
  if (problem) throw new AppError(409, 'UNIT_NOT_SELLABLE', problem, { serial: code });
  return { serial: code, sku: unit.sku, name: unit.name, priceIdr: unit.priceIdr };
}
