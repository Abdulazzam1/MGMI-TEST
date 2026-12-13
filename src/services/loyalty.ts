import { config } from '../config.js';
import type { Db, Tx } from '../db/pool.js';
import { withTransaction } from '../db/pool.js';
import type { SignalType } from '../domain/anomaly-rules.js';
import { phoneHash } from '../lib/crypto.js';
import { AppError, notFound } from '../lib/errors.js';
import { runIdempotent } from '../lib/idempotency.js';
import { lockSerials, type SerialRow } from './serials.js';
import { inspectScan, type OwnerScan, type VerifyInput, type VerifyReply } from './verification.js';

/*
 * Poin butuh DUA bukti: kemasan sudah dibuka (kode gosok) dan unitnya terjual.
 * Urutan kunci menyambung yang sudah ada: ... -> stok -> serial -> akun poin.
 */

/**
 * Anomali yang membuat pemilik unit ini diragukan, sehingga poinnya DITAHAN (bukan
 * hangus) sampai diputuskan manusia. Yang sengaja tidak masuk daftar:
 * OUT_OF_TERRITORY (urusan distributor), PIN_BEFORE_SALE (klaim dininya sudah gugur
 * sendiri), dan PIN_BRUTE_FORCE (tebakannya gagal; orang iseng di rak tidak boleh
 * bisa menahan poin pembeli).
 */
const HOLDING_ANOMALIES: SignalType[] = [
  'IMPOSSIBLE_TRAVEL', 'MANY_DEVICES', 'PIN_REUSED', 'NOT_RELEASED', 'QUARANTINED_UNIT',
];

/** Syarat poin menjadi aktif, dalam satu tempat. `$1` = waktu sekarang, `$2` = HOLDING_ANOMALIES. */
const READY = `
  p.status = 'pending' AND p.available_at <= $1
  AND EXISTS (SELECT 1 FROM serials s WHERE s.id = p.serial_id AND s.status IN ('sold', 'verified'))
  AND NOT EXISTS (SELECT 1 FROM anomalies a
                  WHERE a.serial_id = p.serial_id AND a.status = 'open' AND a.type = ANY($2))`;

export interface ClaimInput extends VerifyInput {
  pin: string;
  phone: string;
}

export type ClaimOutcome =
  | 'active'
  | 'pending'
  | 'queued'
  | 'already_claimed'
  | 'monthly_limit'
  | 'not_eligible';

const MESSAGES: Record<ClaimOutcome, string> = {
  active: 'Poin sudah aktif dan bisa ditukar.',
  pending: 'Poin tercatat dan masih tertunda. Poin aktif otomatis setelah penjualannya terkonfirmasi.',
  queued: 'Klaim tercatat. Pemiliknya ditentukan setelah data penjualan toko kami terima.',
  already_claimed: 'Poin produk ini sudah pernah diklaim.',
  monthly_limit: 'Batas klaim bulan ini sudah tercapai. Produk tetap terdaftar dan bisa diklaim setelahnya.',
  not_eligible: 'Poin belum bisa diberikan untuk produk ini.',
};

export interface ClaimResult {
  claim: ClaimOutcome;
  message: string;
  accountId: string | null;
  points: { id: number; amount: number; status: string; availableAt: Date } | null;
  verification: VerifyReply;
}

interface EarnRow {
  id: number;
  accountId: string;
  points: number;
  status: string;
  availableAt: Date;
}

/**
 * Klaim poin = verifikasi kepemilikan + pencatatan poin dalam satu transaksi. Penolakan
 * dikembalikan sebagai jawaban, bukan error, supaya catatan scan-nya ikut tersimpan.
 */
export async function claimPoints(db: Db, input: ClaimInput, now = new Date()): Promise<ClaimResult> {
  return withTransaction(db, async (tx) => {
    const { reply, proof } = await inspectScan(tx, input, now);
    const answer = (claim: ClaimOutcome, accountId: string | null, earn: EarnRow | null = null): ClaimResult => ({
      claim,
      message: MESSAGES[claim],
      accountId,
      points: earn && { id: earn.id, amount: earn.points, status: earn.status, availableAt: earn.availableAt },
      verification: reply,
    });
    if (!proof) return answer('not_eligible', null);

    const { serial, selloutVisible } = proof;
    const accountId = await openAccount(tx, phoneHash(input.phone));
    await tx.query('UPDATE scans SET account_id = $2 WHERE id = $1', [proof.scanId, accountId]);

    const existing = await findEarn(tx, serial.id);
    if (existing?.accountId === accountId) return answer(existing.status as ClaimOutcome, accountId, existing);
    // Toko masih offline dan sudah ada klaim lain: belum bisa diketahui siapa pembelinya.
    // Keduanya tersimpan di `scans`, lalu diputuskan oleh settleClaims saat toko sync.
    if (existing) return answer(reply.ownership === 'sale_pending' ? 'queued' : 'already_claimed', accountId);
    if (await wasFraud(tx, serial.id)) return answer('not_eligible', accountId);
    if (!selloutVisible && (await unprovenClaims(tx, accountId, now)) >= config.loyalty.maxUnprovenClaimsPerMonth) {
      return answer('monthly_limit', accountId);
    }

    await earn(tx, serial, accountId, selloutVisible ? 'sale' : 'waiting_period', now);
    await activate(tx, [serial.id], now);
    const recorded = (await findEarn(tx, serial.id))!;
    return answer(recorded.status as ClaimOutcome, accountId, recorded);
  });
}

/**
 * Dipanggil tepat setelah sebuah unit tercatat terjual. `owner` adalah pemindai pertama
 * SETELAH jam jual (null bila belum ada). Klaim dari akun lain dibuat sebelum barangnya
 * dibeli, jadi gugur; haknya kembali terbuka untuk pembeli yang sebenarnya.
 */
export async function settleClaims(tx: Tx, serial: SerialRow, owner: OwnerScan | null, now = new Date()): Promise<void> {
  const { rows } = owner
    ? await tx.query(
        `SELECT account_id FROM scans
         WHERE serial_id = $1 AND device_id = $2 AND scanned_at >= $3 AND pin_result = 'ok' AND account_id IS NOT NULL
         ORDER BY scanned_at LIMIT 1`,
        [serial.id, owner.deviceId, owner.scannedAt],
      )
    : { rows: [] };
  const accountId = (rows[0]?.account_id as string | undefined) ?? null;
  await tx.query(
    `UPDATE point_ledger SET status = 'rejected', rejected_reason = 'CLAIM_BEFORE_SALE'
     WHERE serial_id = $1 AND points > 0 AND status = 'pending' AND account_id IS DISTINCT FROM $2`,
    [serial.id, accountId],
  );
  if (!accountId) return;
  if (!(await findEarn(tx, serial.id))) await earn(tx, serial, accountId, 'sale', owner!.scannedAt);
  await activate(tx, [serial.id], now);
}

/**
 * Barang kembali, poinnya ikut kembali. Bila sudah telanjur ditukar, saldonya menjadi
 * minus: membeli, menukar poin, lalu meretur tidak menghasilkan hadiah gratis.
 */
export async function reverseEarn(tx: Tx, serialId: number): Promise<number> {
  const { rows } = await tx.query(
    `UPDATE point_ledger SET status = 'rejected', rejected_reason = 'RETURNED'
     WHERE serial_id = $1 AND points > 0 AND status IN ('pending', 'active') RETURNING points`,
    [serialId],
  );
  return (rows[0]?.points as number | undefined) ?? 0;
}

/**
 * Dijalankan berkala: mengaktifkan poin yang masa tunggunya lewat atau yang anomalinya
 * sudah ditutup. Tiap unit dikunci lebih dulu, supaya klaim ganda yang sedang masuk pada
 * detik yang sama tidak terlewat.
 */
export async function activatePending(db: Db, now = new Date()): Promise<{ activated: number }> {
  const { rows } = await db.query(
    `SELECT s.code, s.id FROM point_ledger p JOIN serials s ON s.id = p.serial_id WHERE ${READY} ORDER BY p.id LIMIT 500`,
    [now, HOLDING_ANOMALIES],
  );
  let activated = 0;
  for (const { code, id } of rows as { code: string; id: number }[]) {
    activated += await withTransaction(db, async (tx) => {
      await lockSerials(tx, [code]);
      return activate(tx, [id], now);
    });
  }
  return { activated };
}

/**
 * Keputusan manusia atas klaim yang ditahan. Menolak juga berlaku untuk poin yang sudah
 * aktif: bila sudah telanjur ditukar, saldonya menjadi minus dan penukaran berikutnya
 * tertahan sampai tertutup.
 */
export async function reviewClaim(db: Db, claimId: number, decision: 'approve' | 'reject', note: string) {
  return withTransaction(db, async (tx) => {
    const found = await tx.query(
      'SELECT s.code FROM point_ledger p JOIN serials s ON s.id = p.serial_id WHERE p.id = $1', [claimId]);
    if (!found.rows[0]) throw notFound(`Klaim ${claimId}`);
    const serial = (await lockSerials(tx, [found.rows[0].code])).get(found.rows[0].code)!;
    if (decision === 'approve' && serial.status !== 'sold' && serial.status !== 'verified') {
      throw new AppError(409, 'SALE_NOT_PROVEN', 'Unit ini belum tercatat terjual, jadi poinnya belum bisa diaktifkan');
    }
    const { rows } = await tx.query(
      decision === 'approve'
        ? `UPDATE point_ledger SET status = 'active', note = $2 WHERE id = $1 AND status = 'pending' RETURNING status`
        : `UPDATE point_ledger SET status = 'rejected', rejected_reason = 'FRAUD', note = $2
           WHERE id = $1 AND status IN ('pending', 'active') RETURNING status`,
      [claimId, note],
    );
    if (!rows[0]) throw new AppError(409, 'CLAIM_ALREADY_DECIDED', 'Klaim ini sudah tidak bisa diubah');
    return { id: claimId, serial: serial.code, status: rows[0].status as string };
  });
}

export interface RedeemInput {
  accountId: string;
  points: number;
  reward: string;
}

/**
 * Akun dikunci, baru saldo dihitung: dua penukaran bersamaan tidak bisa memakai poin
 * yang sama. Saldo selalu dijumlahkan dari buku besar, tidak disimpan terpisah.
 */
export async function redeemPoints(db: Db, idempotencyKey: string, input: RedeemInput) {
  return withTransaction(db, (tx) =>
    runIdempotent(tx, 'loyalty.redeem', idempotencyKey, input, async () => {
      const account = await tx.query('SELECT id FROM loyalty_accounts WHERE id = $1 FOR NO KEY UPDATE', [input.accountId]);
      if (!account.rows[0]) throw notFound(`Akun ${input.accountId}`);
      const balance = await balanceOf(tx, input.accountId);
      if (balance < input.points) {
        throw new AppError(409, 'INSUFFICIENT_POINTS', 'Saldo poin tidak mencukupi', { balance, requested: input.points });
      }
      const { rows } = await tx.query(
        `INSERT INTO point_ledger (account_id, points, status, available_at, note)
         VALUES ($1, $2, 'active', now(), $3) RETURNING id`,
        [input.accountId, -input.points, input.reward],
      );
      return { id: rows[0].id as number, accountId: input.accountId, redeemed: input.points, balance: balance - input.points };
    }),
  );
}

export async function getAccount(db: Db, id: string) {
  const account = await db.query('SELECT id, created_at AS "createdAt" FROM loyalty_accounts WHERE id = $1', [id]);
  if (!account.rows[0]) throw notFound(`Akun ${id}`);
  const { rows } = await db.query(
    `SELECT p.id, s.code AS serial, p.points, p.status, p.proof, p.available_at AS "availableAt",
            p.rejected_reason AS "rejectedReason", p.note, p.created_at AS "createdAt"
     FROM point_ledger p LEFT JOIN serials s ON s.id = p.serial_id WHERE p.account_id = $1 ORDER BY p.id DESC LIMIT 200`,
    [id],
  );
  return { ...account.rows[0], balance: await balanceOf(db, id), pending: await balanceOf(db, id, 'pending'), entries: rows };
}

// ------------------------------------------------------------------------- Pembantu --

/**
 * Membuka akun bila belum ada, sekaligus menguncinya supaya batas bulanan tidak bisa
 * dilewati dengan klaim bersamaan. NO KEY UPDATE: pencatatan poin di transaksi lain
 * (yang hanya butuh kunci FK) tidak ikut tertahan.
 */
async function openAccount(tx: Tx, hash: string): Promise<string> {
  await tx.query('INSERT INTO loyalty_accounts (phone_hash) VALUES ($1) ON CONFLICT DO NOTHING', [hash]);
  const { rows } = await tx.query('SELECT id FROM loyalty_accounts WHERE phone_hash = $1 FOR NO KEY UPDATE', [hash]);
  return rows[0].id as string;
}

async function findEarn(tx: Tx, serialId: number): Promise<EarnRow | null> {
  const { rows } = await tx.query(
    `SELECT id, account_id AS "accountId", points, status, available_at AS "availableAt"
     FROM point_ledger WHERE serial_id = $1 AND points > 0 AND status <> 'rejected'`,
    [serialId],
  );
  return (rows[0] as EarnRow | undefined) ?? null;
}

/** Nilai poin dihitung server dari harga produk, tidak pernah dikirim klien. */
async function earn(tx: Tx, serial: SerialRow, accountId: string, proof: 'sale' | 'waiting_period', claimedAt: Date) {
  await tx.query(
    `INSERT INTO point_ledger (account_id, serial_id, points, status, proof, available_at, created_at)
     SELECT $1, $2, greatest(1, price_idr / $3::int), 'pending', $4,
            $5::timestamptz + CASE WHEN $4 = 'waiting_period' THEN make_interval(days => $6::int) ELSE interval '0' END, $5
     FROM products WHERE id = $7`,
    [accountId, serial.id, config.loyalty.rupiahPerPoint, proof, claimedAt, config.loyalty.waitingDays, serial.productId],
  );
}

/** Pemanggil wajib sudah mengunci serialnya. */
async function activate(tx: Tx, serialIds: number[], now: Date): Promise<number> {
  const { rowCount } = await tx.query(
    `UPDATE point_ledger p SET status = 'active' WHERE p.serial_id = ANY($3) AND ${READY}`,
    [now, HOLDING_ANOMALIES, serialIds],
  );
  return rowCount ?? 0;
}

async function wasFraud(tx: Tx, serialId: number): Promise<boolean> {
  const { rowCount } = await tx.query(
    `SELECT 1 FROM point_ledger WHERE serial_id = $1 AND rejected_reason = 'FRAUD' LIMIT 1`, [serialId]);
  return rowCount !== 0;
}

async function unprovenClaims(tx: Tx, accountId: string, now: Date): Promise<number> {
  const { rows } = await tx.query(
    `SELECT count(*) AS n FROM point_ledger
     WHERE account_id = $1 AND proof = 'waiting_period' AND status <> 'rejected'
       AND created_at > $2::timestamptz - interval '30 days'`,
    [accountId, now],
  );
  return rows[0].n as number;
}

async function balanceOf(tx: Db | Tx, accountId: string, status: 'active' | 'pending' = 'active'): Promise<number> {
  const { rows } = await tx.query(
    'SELECT coalesce(sum(points), 0)::bigint AS total FROM point_ledger WHERE account_id = $1 AND status = $2',
    [accountId, status],
  );
  return rows[0].total as number;
}
