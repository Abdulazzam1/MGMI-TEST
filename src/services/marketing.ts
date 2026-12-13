import { config } from '../config.js';
import type { Db } from '../db/pool.js';
import { withTransaction } from '../db/pool.js';
import {
  estimateSellOut, incrementalRoas, measureLift, scanRate,
  type DcCalibration, type ExperimentPair, type RegionScans,
} from '../domain/attribution.js';
import { newVoucherCode, phoneHash } from '../lib/crypto.js';
import { notFound } from '../lib/errors.js';
import { findRegion, inspectScan, toPoint, type VerifyInput, type VerifyReply } from './verification.js';

/*
 * Menghubungkan iklan ke penjualan di kanal yang datanya tidak kita miliki. Voucher
 * ditukar di KEMASAN (scan pemilik + kode gosok), bukan di kasir, sehingga tidak butuh
 * integrasi apa pun dengan Indomaret.
 */

export interface TouchpointInput {
  clickId: string;
  campaign: string;
  creative: string;
  region?: string;
  clickedAt?: string;
}

/** Satu klik = satu baris, walau halaman promonya dimuat ulang. Yang pertama berlaku. */
export async function recordTouchpoint(db: Db, input: TouchpointInput) {
  if (input.region) {
    const region = await db.query('SELECT 1 FROM regions WHERE code = $1', [input.region]);
    if (region.rowCount === 0) throw notFound(`Wilayah ${input.region}`);
  }
  const inserted = await db.query(
    `INSERT INTO ad_touchpoints (click_id, campaign, creative, region_code, clicked_at)
     VALUES ($1, $2, $3, $4, least(coalesce($5, now()), now())) ON CONFLICT (click_id) DO NOTHING`,
    [input.clickId, input.campaign, input.creative, input.region ?? null, input.clickedAt ?? null],
  );
  return { clickId: input.clickId, recorded: inserted.rowCount === 1 };
}

export interface VoucherInput {
  clickId: string;
  phone: string;
  lat?: number;
  lng?: number;
}

/** Menekan tombol dua kali mengembalikan voucher yang sama, bukan voucher baru. */
export async function issueVoucher(db: Db, input: VoucherInput, now = new Date()) {
  return withTransaction(db, async (tx) => {
    const click = await tx.query('SELECT region_code FROM ad_touchpoints WHERE click_id = $1', [input.clickId]);
    if (!click.rows[0]) throw notFound(`Klik ${input.clickId}`);
    const point = toPoint(input);
    const region = (point && (await findRegion(tx, point))?.code) ?? (click.rows[0].region_code as string | null);

    const hash = phoneHash(input.phone);
    await tx.query(
      `INSERT INTO voucher_claims (code, click_id, phone_hash, region_code, nearest_location_id, issued_at, expires_at)
       VALUES ($1, $2, $3, $4,
               (SELECT l.id FROM territories t JOIN locations l ON l.id = t.location_id
                WHERE t.region_code = $4 AND l.type = 'MODERN_TRADE' ORDER BY (l.region_code = $4) DESC, l.id LIMIT 1),
               $5, $5::timestamptz + make_interval(days => $6::int))
       ON CONFLICT (click_id, phone_hash) DO NOTHING`,
      [newVoucherCode(), input.clickId, hash, region, now, config.voucherDays],
    );
    const { rows } = await tx.query(
      `SELECT v.code, v.region_code AS region, l.name AS "nearestStore", v.expires_at AS "expiresAt"
       FROM voucher_claims v LEFT JOIN locations l ON l.id = v.nearest_location_id
       WHERE v.click_id = $1 AND v.phone_hash = $2`,
      [input.clickId, hash],
    );
    return rows[0] as { code: string; region: string | null; nearestStore: string | null; expiresAt: Date };
  });
}

export interface RedeemVoucherInput extends VerifyInput {
  voucher: string;
  pin: string;
}

export type VoucherOutcome =
  | 'redeemed'
  | 'voucher_used'
  | 'voucher_expired'
  | 'serial_used'
  | 'opened_before_voucher'
  | 'not_eligible';

const MESSAGES: Record<VoucherOutcome, string> = {
  redeemed: 'Voucher berhasil ditukar. Terima kasih!',
  voucher_used: 'Voucher ini sudah pernah ditukar.',
  voucher_expired: 'Masa berlaku voucher ini sudah habis.',
  serial_used: 'Produk ini sudah dipakai menukar voucher lain.',
  opened_before_voucher: 'Produk ini sudah terdaftar sebelum voucher diterbitkan.',
  not_eligible: 'Voucher belum bisa ditukar dengan produk ini.',
};

/**
 * Seperti klaim poin: penolakan adalah jawaban, bukan error, supaya catatan scan (dan
 * hitungan salah PIN) tetap tersimpan. Urutan kunci: stok -> serial -> voucher.
 */
export async function redeemVoucher(db: Db, input: RedeemVoucherInput, now = new Date()) {
  // Diperiksa sebelum PIN dinilai, jadi tidak bisa dipakai menebak PIN tanpa tercatat.
  const known = await db.query('SELECT 1 FROM voucher_claims WHERE code = $1', [input.voucher]);
  if (known.rowCount === 0) throw notFound('Voucher');

  return withTransaction(db, async (tx) => {
    const { reply, proof } = await inspectScan(tx, input, now);
    const answer = (outcome: VoucherOutcome): { outcome: VoucherOutcome; message: string; verification: VerifyReply } => ({
      outcome,
      message: MESSAGES[outcome],
      verification: reply,
    });
    // 'sale_pending': toko belum sync. Voucher dibiarkan utuh supaya bisa dicoba lagi.
    if (!proof || reply.ownership !== 'verified') return answer('not_eligible');

    const { rows } = await tx.query(
      `SELECT v.serial_id AS "serialId", v.expires_at <= $3 AS expired, s.verified_at < v.issued_at AS stale,
              EXISTS (SELECT 1 FROM voucher_claims x WHERE x.serial_id = s.id) AS "serialUsed"
       FROM voucher_claims v, serials s WHERE v.code = $1 AND s.id = $2 FOR UPDATE OF v`,
      [input.voucher, proof.serial.id, now],
    );
    const voucher = rows[0] as { serialId: number | null; expired: boolean; stale: boolean; serialUsed: boolean };
    // Jawaban pertama hilang di jalan lalu dikirim ulang: sama, tanpa efek baru.
    if (voucher.serialId === proof.serial.id) return answer('redeemed');
    if (voucher.serialId !== null) return answer('voucher_used');
    if (voucher.expired) return answer('voucher_expired');
    if (voucher.serialUsed) return answer('serial_used');
    // Unit lama di rumah bukan hasil dari iklan yang baru diklik.
    if (voucher.stale) return answer('opened_before_voucher');

    await tx.query('UPDATE voucher_claims SET redeemed_at = $2, serial_id = $3, scan_id = $4 WHERE code = $1', [
      input.voucher, now, proof.serial.id, proof.scanId,
    ]);
    return answer('redeemed');
  });
}

/** Tanggal inklusif dalam WIB; baseline = jendela sama panjang tepat sebelumnya. */
const BOUNDS = `bounds AS (
  SELECT ($1::date)::timestamp AT TIME ZONE 'Asia/Jakarta' AS start_at,
         ($2::date + 1)::timestamp AT TIME ZONE 'Asia/Jakarta' AS end_at,
         ($1::date - ($2::date + 1 - $1::date))::timestamp AT TIME ZONE 'Asia/Jakarta' AS baseline_at)`;

/**
 * Tiga lapis dalam satu laporan. Rumusnya ada di domain/attribution.ts; di sini hanya
 * pengambilan faktanya. "Scan pemilik" = scan yang menjadikan unit milik konsumen, jadi
 * satu unit dihitung satu kali berapa pun kali ia dipindai.
 */
export async function attributionReport(db: Db, campaign: string, from: string, to: string) {
  const ownerScans = `owner_scans AS (
    SELECT DISTINCT ON (s.id) s.id, s.product_id, s.current_location_id AS location_id, sc.region_code, sc.scanned_at
    FROM serials s JOIN scans sc ON sc.serial_id = s.id AND sc.pin_result = 'ok' AND sc.scanned_at = s.verified_at
    JOIN locations l ON l.id = s.current_location_id AND l.type = 'MODERN_TRADE'
    JOIN territories t ON t.location_id = l.id AND t.region_code = sc.region_code
    WHERE s.status = 'verified' AND sc.scanned_at < (SELECT end_at FROM bounds) ORDER BY s.id, sc.id)`;

  const [vouchers, scans, calibration, pairs, spend, margin] = await Promise.all([
    db.query(
      `WITH ${BOUNDS}
       SELECT coalesce(sc.region_code, v.region_code) AS region, count(*)::int AS units
       FROM voucher_claims v JOIN ad_touchpoints a ON a.click_id = v.click_id LEFT JOIN scans sc ON sc.id = v.scan_id, bounds b
       WHERE a.campaign = $3 AND v.redeemed_at >= b.start_at AND v.redeemed_at < b.end_at
         AND NOT EXISTS (SELECT 1 FROM returns r WHERE r.serial_id = v.serial_id)
       GROUP BY 1 ORDER BY 1`,
      [from, to, campaign],
    ),
    db.query(
      `WITH ${BOUNDS}, ${ownerScans}
       SELECT l.code AS dc, t.region_code AS region,
              (count(o.id) FILTER (WHERE o.scanned_at >= b.baseline_at AND o.scanned_at < b.start_at))::int AS baseline,
              (count(o.id) FILTER (WHERE o.scanned_at >= b.start_at))::int AS period
       FROM bounds b CROSS JOIN territories t JOIN locations l ON l.id = t.location_id AND l.type = 'MODERN_TRADE'
       LEFT JOIN owner_scans o ON o.location_id = l.id AND o.region_code = t.region_code
       GROUP BY l.code, t.region_code ORDER BY 1, 2`,
      [from, to],
    ),
    db.query(
      `WITH ${BOUNDS}, ${ownerScans}
       SELECT l.code AS dc, (SELECT count(*)::int FROM owner_scans o WHERE o.location_id = l.id) AS "ownerScans",
              (SELECT coalesce(sum(units), 0)::int FROM dc_orders_weekly d
               WHERE d.location_id = l.id AND d.week_start <= $2::date) AS "sellIn"
       FROM locations l WHERE l.type = 'MODERN_TRADE' ORDER BY 1`,
      [from, to],
    ),
    db.query(
      `SELECT treatment_region AS treatment, control_region AS control FROM ad_experiment_pairs
       WHERE campaign = $1 ORDER BY treatment_region`,
      [campaign],
    ),
    db.query(
      `SELECT region_code AS region, sum(spend_idr)::bigint AS spend FROM ad_spend_daily
       WHERE campaign = $1 AND day BETWEEN $2::date AND $3::date GROUP BY 1 ORDER BY 1`,
      [campaign, from, to],
    ),
    // Margin rata-rata mengikuti campuran produk yang benar-benar terjual di rayon iklan.
    db.query(
      `WITH ${BOUNDS}, ${ownerScans}
       SELECT avg(p.gross_margin_idr)::float8 AS margin FROM owner_scans o JOIN products p ON p.id = o.product_id, bounds b
       WHERE o.scanned_at >= b.start_at
         AND o.region_code IN (SELECT treatment_region FROM ad_experiment_pairs WHERE campaign = $3)`,
      [from, to, campaign],
    ),
  ]);

  const spendOf = new Map((spend.rows as { region: string; spend: number }[]).map((row) => [row.region, row.spend]));
  const calibrations = calibration.rows as DcCalibration[];
  const sellOut = estimateSellOut(scans.rows as RegionScans[], calibrations);
  const lift = measureLift(pairs.rows as ExperimentPair[], sellOut);
  // Hanya belanja di rayon iklan: unit tambahannya pun hanya diukur di sana.
  const experimentSpend = lift.pairs.reduce((total, pair) => total + (spendOf.get(pair.treatment) ?? 0), 0);
  const marginPerUnit = margin.rows[0].margin as number | null;

  return {
    campaign, from, to,
    vouchers: (vouchers.rows as { region: string | null; units: number }[]).map((row) => {
      const cost = row.region === null ? undefined : spendOf.get(row.region);
      return { ...row, spendIdr: cost ?? null, costPerUnitIdr: cost === undefined ? null : Math.round(cost / row.units) };
    }),
    scanRates: calibrations.map((row) => ({ ...row, scanRate: round(scanRate(row), 4) })),
    sellOut: sellOut.map((row) => ({
      ...row, baselineUnits: round(row.baselineUnits, 1), periodUnits: round(row.periodUnits, 1),
    })),
    experiment: {
      pairs: lift.pairs.map((pair) => ({
        treatment: pair.treatment, control: pair.control,
        incrementalUnits: round(pair.incrementalUnits, 1), lift: round(pair.lift, 4),
      })),
      incrementalUnits: round(lift.incrementalUnits, 1),
      lift: round(lift.lift, 4),
      spendIdr: experimentSpend,
      marginPerUnitIdr: round(marginPerUnit, 0),
      incrementalRoas: round(incrementalRoas(lift.incrementalUnits, marginPerUnit, experimentSpend), 4),
    },
  };
}

const round = (value: number | null, digits: number) =>
  value === null ? null : Math.round(value * 10 ** digits) / 10 ** digits;
