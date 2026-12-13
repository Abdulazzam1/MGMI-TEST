import { config } from '../config.js';
import type { Db, Tx } from '../db/pool.js';
import { withTransaction } from '../db/pool.js';
import {
  CLONE_SIGNALS, evaluateScan, type PinResult, type ScanFact, type Signal, type SignalType,
} from '../domain/anomaly-rules.js';
import type { SerialStatus } from '../domain/serial-state.js';
import { parseQr, safeEqual, scratchPin } from '../lib/crypto.js';
import { RetryableError } from '../lib/errors.js';
import { nearestRegion, type Point, type Region } from '../lib/geo.js';
import { lockSerials, transitionSerials, type SerialRow } from './serials.js';
import { lockStock } from './stock.js';

export interface VerifyInput {
  qr: string;
  /** Kode gosok di dalam segel. Tanpa PIN: cek keaslian saja. Dengan PIN: klaim kepemilikan. */
  pin?: string;
  deviceId: string;
  lat?: number;
  lng?: number;
}

export type Verdict = 'AUTHENTIC' | 'SUSPICIOUS' | 'COUNTERFEIT';
export type Ownership =
  | 'verified'
  | 'verified_by_other'
  | 'pin_required'
  | 'pin_wrong'
  | 'pin_locked'
  | 'sale_pending'
  | 'not_sold_yet'
  | 'unavailable';

const MESSAGES: Record<Ownership, string> = {
  verified: 'Produk asli dan terdaftar atas perangkat ini. Terima kasih!',
  verified_by_other: 'Produk asli, tetapi sudah diverifikasi perangkat lain. Bila kemasan masih tersegel saat Anda beli, hubungi kami.',
  pin_required: 'Produk asli. Gosok kode di dalam segel untuk mendaftarkan kepemilikan.',
  pin_wrong: 'Produk asli, tetapi kode gosok tidak cocok. Periksa kembali 6 angkanya.',
  pin_locked: 'Terlalu banyak percobaan kode gosok. Coba lagi dalam 24 jam atau hubungi kami.',
  sale_pending: 'Produk asli. Transaksi toko belum kami terima; kepemilikan terkonfirmasi otomatis setelah data toko masuk.',
  not_sold_yet: 'Produk asli dan belum tercatat terjual. Kode gosok bisa dipakai setelah pembelian.',
  unavailable: 'Kami belum bisa memastikan produk ini. Jangan dikonsumsi dulu dan hubungi layanan konsumen.',
};

export interface VerifyReply {
  verdict: Verdict;
  ownership: Ownership;
  message: string;
  serial?: { code: string; status: SerialStatus };
  signals?: SignalType[];
}

/** Fakta di balik jawaban, untuk modul yang memberi hadiah atas kepemilikan. */
export interface OwnerProof {
  scanId: number;
  serial: SerialRow;
  /** false = kanal tanpa data penjualan, jadi belum ada bukti jual yang sebenarnya. */
  selloutVisible: boolean;
}

export const verifyScan = (db: Db, input: VerifyInput, now = new Date()): Promise<VerifyReply> =>
  withTransaction(db, async (tx) => (await inspectScan(tx, input, now)).reply);

/**
 * Inti verifikasi. `proof` hanya terisi bila pemindai terbukti memegang isi kemasannya:
 * PIN benar, unitnya tidak bermasalah, dan belum dimiliki perangkat lain.
 *
 * Pemanggil TIDAK boleh melempar error setelah PIN salah: rollback akan ikut menghapus
 * catatan percobaannya, dan batas tebakan PIN tidak pernah tercapai.
 */
export async function inspectScan(
  tx: Tx,
  input: VerifyInput,
  now: Date,
): Promise<{ reply: VerifyReply; proof: OwnerProof | null }> {
  const point = toPoint(input);
  const region = point ? await findRegion(tx, point) : null;

  const code = parseQr(input.qr);
  if (!code || (await tx.query('SELECT 1 FROM serials WHERE code = $1', [code])).rowCount === 0) {
    await tx.query(
      `INSERT INTO scans (raw_code, device_id, lat, lng, region_code, pin_result, verdict, scanned_at)
       VALUES ($1, $2, $3, $4, $5, 'none', 'COUNTERFEIT', $6)`,
      [input.qr, input.deviceId, point?.lat ?? null, point?.lng ?? null, region?.code ?? null, now],
    );
    return {
      reply: {
        verdict: 'COUNTERFEIT',
        ownership: 'unavailable',
        message: 'Kode ini tidak pernah kami terbitkan. Produk kemungkinan besar palsu.',
      },
      proof: null,
    };
  }

  // Penjualan di kanal tanpa data (Indomaret, distributor) baru terlihat dari scan
  // pemilik, dan saat itu juga stok di titik tersebut berkurang. Stok dikunci lebih
  // dulu daripada serial, sama seperti semua alur lain.
  const { rows: inferable } = await tx.query(
    `SELECT s.product_id, s.current_location_id FROM serials s JOIN locations l ON l.id = s.current_location_id
     WHERE s.code = $1 AND s.status = 'distributed' AND NOT l.sellout_visible AND $2`,
    [code, input.pin !== undefined],
  );
  const stock = inferable[0] ? await lockStock(tx, [inferable[0].product_id], [inferable[0].current_location_id]) : null;

  const serial = (await lockSerials(tx, [code])).get(code)!;
  const { rows } = await tx.query('SELECT id, type, sellout_visible FROM locations WHERE id = $1', [serial.locationId]);
  const holder = rows[0] as { id: number; type: string; sellout_visible: boolean } | undefined;

  const pin = await checkPin(tx, serial, input, now);
  const signals = evaluateScan({
    scan: { deviceId: input.deviceId, at: now, point },
    history: await recentScans(tx, serial.id, now),
    status: serial.status,
    quarantined: serial.quarantined,
    selloutVisible: holder?.sellout_visible ?? true,
    verifiedDeviceId: serial.verifiedDeviceId,
    pin,
    insideTerritory: await isInsideTerritory(tx, holder, region),
  });

  const blocked = signals.some((signal) => signal.type === 'NOT_RELEASED' || signal.type === 'QUARANTINED_UNIT');
  const cloneSuspected =
    signals.some((signal) => CLONE_SIGNALS.includes(signal.type)) || (await hasOpenCloneAnomaly(tx, serial.id));

  // QR bisa difoto, isi segel tidak. Maka PIN yang benar mengalahkan kecurigaan QR
  // kloning: pembeli asli tidak boleh dihukum karena ada orang lain menyalin QR-nya.
  const hasPackage = pin === 'ok' && !blocked;
  const refId = `${serial.code}@${now.toISOString()}`;
  if (hasPackage && serial.status === 'distributed' && holder && !holder.sellout_visible) {
    if (!stock?.has(serial.productId, holder.id)) throw new RetryableError('serial berpindah lokasi');
    const ref = { refType: 'owner_scan', refId, occurredAt: now };
    await stock.move(serial.productId, holder.id, { onHand: -1, reason: 'INFERRED_SALE', ...ref });
    await transitionSerials(tx, [serial], 'sold', { ...ref, soldChannel: holder.type });
  }
  if (hasPackage && serial.status === 'sold') {
    await transitionSerials(tx, [serial], 'verified', {
      refType: 'owner_scan', refId, occurredAt: now, verifiedDeviceId: input.deviceId,
    });
    serial.verifiedDeviceId = input.deviceId;
  }

  const suspicious = blocked || signals.some((signal) => signal.type === 'PIN_REUSED') || (cloneSuspected && pin !== 'ok');
  const verdict: Verdict = suspicious ? 'SUSPICIOUS' : 'AUTHENTIC';
  const ownership = blocked ? 'unavailable' : ownershipOf(serial, pin, input.deviceId, holder?.sellout_visible ?? true);

  const inserted = await tx.query(
    `INSERT INTO scans (serial_id, raw_code, device_id, lat, lng, region_code, pin_result, verdict, signals, scanned_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING id`,
    [serial.id, code, input.deviceId, point?.lat ?? null, point?.lng ?? null, region?.code ?? null, pin, verdict,
      signals.map((signal) => signal.type), now],
  );
  for (const signal of signals) await recordAnomaly(tx, serial, signal, region, now);

  const reply: VerifyReply = {
    verdict,
    ownership,
    message: suspicious && ownership !== 'unavailable'
      ? 'Kode ini dipindai dengan pola tidak wajar dan mungkin disalin. Periksa segel kemasan dan hubungi kami bila ragu.'
      : MESSAGES[ownership],
    serial: { code: serial.code, status: serial.status },
    // Pelanggaran wilayah adalah urusan kami dengan distributor. Produknya asli,
    // jadi konsumen tidak perlu dibuat khawatir.
    signals: signals.filter((signal) => signal.type !== 'OUT_OF_TERRITORY').map((signal) => signal.type),
  };
  const isOwner = hasPackage && (ownership === 'verified' || ownership === 'sale_pending');
  return {
    reply,
    proof: isOwner ? { scanId: inserted.rows[0].id, serial, selloutVisible: holder?.sellout_visible ?? true } : null,
  };
}

function ownershipOf(serial: SerialRow, pin: PinResult, deviceId: string, selloutVisible: boolean): Ownership {
  if (serial.status === 'verified') return serial.verifiedDeviceId === deviceId ? 'verified' : 'verified_by_other';
  if (pin === 'wrong') return 'pin_wrong';
  if (pin === 'locked') return 'pin_locked';
  if (serial.status === 'distributed' && selloutVisible) return pin === 'ok' ? 'sale_pending' : 'not_sold_yet';
  return 'pin_required';
}

export interface OwnerScan {
  deviceId: string;
  scannedAt: Date;
}

/**
 * Dipanggil saat penjualan toko baru tiba dari antrean offline. Konsumen bisa saja
 * sudah menggosok PIN di rumah sebelum toko kembali online; itu bukan fraud, jadi
 * klaimnya diselesaikan di sini. PIN yang dipakai SEBELUM jam penjualan diabaikan
 * sebagai klaim dan anomalinya dibiarkan terbuka.
 */
export async function settlePendingOwnerScan(tx: Tx, serial: SerialRow, soldAt: Date): Promise<OwnerScan | null> {
  const { rows } = await tx.query(
    `SELECT device_id, scanned_at FROM scans WHERE serial_id = $1 AND pin_result = 'ok' ORDER BY scanned_at`,
    [serial.id],
  );
  const claims = rows as { device_id: string; scanned_at: Date }[];
  const earliest = soldAt.getTime() - config.clockSkewMinutes * 60_000;
  const owner = claims.find((claim) => claim.scanned_at.getTime() >= earliest);
  if (!owner) return null;
  await transitionSerials(tx, [serial], 'verified', {
    refType: 'owner_scan',
    refId: `${serial.code}@${owner.scanned_at.toISOString()}`,
    occurredAt: owner.scanned_at,
    verifiedDeviceId: owner.device_id,
  });
  if (owner === claims[0]) {
    await tx.query(
      `UPDATE anomalies SET status = 'resolved' WHERE serial_id = $1 AND type = 'PIN_BEFORE_SALE' AND status = 'open'`,
      [serial.id],
    );
  }
  return { deviceId: owner.device_id, scannedAt: owner.scanned_at };
}

// ------------------------------------------------------------------------- Pembantu --

const round2 = (value: number) => Math.round(value * 100) / 100;

/** Dibulatkan ~1 km SEBELUM dipakai untuk apa pun. */
export const toPoint = (input: { lat?: number; lng?: number }): Point | null =>
  input.lat === undefined || input.lng === undefined ? null : { lat: round2(input.lat), lng: round2(input.lng) };

export async function findRegion(tx: Tx, point: Point): Promise<Region | null> {
  const { rows } = await tx.query('SELECT code, name, lat, lng FROM regions');
  return nearestRegion(point, rows as Region[]);
}

async function checkPin(tx: Tx, serial: SerialRow, input: VerifyInput, now: Date): Promise<PinResult> {
  if (input.pin === undefined) return 'none';
  const { rows } = await tx.query(
    `SELECT count(*) AS total, count(*) FILTER (WHERE device_id = $3) AS by_device FROM scans
     WHERE serial_id = $1 AND pin_result = 'wrong' AND scanned_at > $2::timestamptz - interval '24 hours'`,
    [serial.id, now, input.deviceId],
  );
  const { maxPinFailures, maxPinFailuresPerSerial } = config.fraud;
  if (rows[0].by_device >= maxPinFailures || rows[0].total >= maxPinFailuresPerSerial) return 'locked';
  return safeEqual(input.pin, scratchPin(serial.code)) ? 'ok' : 'wrong';
}

async function recentScans(tx: Tx, serialId: number, now: Date): Promise<ScanFact[]> {
  const { rows } = await tx.query(
    `SELECT device_id, lat, lng, scanned_at FROM scans
     WHERE serial_id = $1 AND scanned_at > $2::timestamptz - make_interval(hours => $3::int)
     ORDER BY scanned_at DESC LIMIT 200`,
    [serialId, now, config.fraud.windowHours],
  );
  return rows.map((row) => ({
    deviceId: row.device_id,
    at: row.scanned_at,
    point: row.lat === null ? null : { lat: row.lat, lng: row.lng },
  }));
}

async function isInsideTerritory(tx: Tx, holder: { id: number } | undefined, region: Region | null) {
  if (!holder || !region) return null;
  const { rows } = await tx.query(
    'SELECT count(*) AS total, count(*) FILTER (WHERE region_code = $2) AS matching FROM territories WHERE location_id = $1',
    [holder.id, region.code],
  );
  return rows[0].total === 0 ? null : rows[0].matching > 0;
}

async function hasOpenCloneAnomaly(tx: Tx, serialId: number): Promise<boolean> {
  const { rows } = await tx.query(
    `SELECT 1 FROM anomalies WHERE serial_id = $1 AND status = 'open' AND type = ANY($2) LIMIT 1`,
    [serialId, CLONE_SIGNALS],
  );
  return rows.length > 0;
}

async function recordAnomaly(tx: Tx, serial: SerialRow, signal: Signal, region: Region | null, now: Date) {
  await tx.query(
    `INSERT INTO anomalies (type, severity, serial_id, location_id, details, first_seen_at, last_seen_at)
     VALUES ($1, $2, $3, $4, $5, $6, $6)
     ON CONFLICT (serial_id, type) WHERE status = 'open'
     DO UPDATE SET occurrences = anomalies.occurrences + 1, last_seen_at = EXCLUDED.last_seen_at, details = EXCLUDED.details`,
    [signal.type, signal.severity, serial.id, serial.locationId, JSON.stringify({ ...signal.details, region: region?.code ?? null }), now],
  );
}
