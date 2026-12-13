import type { Db } from '../db/pool.js';

const SALES_WINDOW_DAYS = 14;

/**
 * Satu layar untuk semua titik simpan. Laju jual dihitung dari ledger, dibagi umur data
 * yang sebenarnya supaya lokasi baru tidak terlihat seolah-olah tidak laku.
 */
export async function stockOverview(db: Db) {
  const { rows } = await db.query(
    `WITH sales AS (
       SELECT product_id, location_id, -sum(delta_on_hand) AS units FROM stock_ledger
       WHERE reason IN ('POS_SALE', 'ORDER_FULFILLED', 'INFERRED_SALE') AND occurred_at > now() - make_interval(days => $1::int)
       GROUP BY 1, 2),
     age AS (
       SELECT product_id, location_id, least($1::int, greatest(1, ceil(extract(epoch FROM now() - min(occurred_at)) / 86400))) AS days
       FROM stock_ledger GROUP BY 1, 2),
     base AS (
       SELECT p.sku, l.code AS location, l.type, l.region_code AS region, NOT l.sellout_visible AS estimated,
              s.on_hand, s.reserved, s.quarantine, s.on_hand - s.reserved - s.quarantine AS atp, s.min_stock, s.lead_time_days,
              coalesce(sales.units, 0)::float8 / coalesce(age.days, 1)::float8 AS daily
       FROM stock_levels s JOIN products p ON p.id = s.product_id JOIN locations l ON l.id = s.location_id
       LEFT JOIN sales USING (product_id, location_id) LEFT JOIN age USING (product_id, location_id)),
     doi AS (SELECT *, CASE WHEN daily > 0 THEN atp / daily END AS days FROM base)
     SELECT sku, location, type, region, estimated, on_hand AS "onHand", reserved, quarantine, atp, min_stock AS "minStock",
            round(daily::numeric, 2)::float8 AS "dailySales", round(days::numeric, 1)::float8 AS "daysOfInventory",
            CASE WHEN atp <= 0 THEN 'OUT'
                 WHEN atp <= min_stock OR days <= lead_time_days THEN 'CRITICAL'
                 WHEN days <= lead_time_days * 1.5 THEN 'LOW'
                 ELSE 'OK' END AS status
     FROM doi ORDER BY sku, location`,
    [SALES_WINDOW_DAYS],
  );
  return { salesWindowDays: SALES_WINDOW_DAYS, rows };
}

/**
 * Radar diversi. Satu scan di luar wilayah bisa berarti pembeli sedang bepergian, jadi
 * yang dinilai adalah pola: berapa persen unit distributor ini muncul di luar wilayah,
 * dan apakah unit-unit itu berasal dari KARTON yang sama. Pembeli perorangan membawa satu
 * unit; hanya pengalihan stok yang memindahkan isi satu karton.
 */
export async function diversionReport(db: Db, minUnitsPerCarton = 3) {
  const { rows } = await db.query(
    `WITH located AS (
       SELECT DISTINCT ON (sc.serial_id, sc.region_code)
              sc.serial_id, sc.region_code, s.carton_id, s.current_location_id AS holder_id,
              EXISTS (SELECT 1 FROM territories t
                      WHERE t.location_id = s.current_location_id AND t.region_code = sc.region_code) AS inside
       FROM scans sc JOIN serials s ON s.id = sc.serial_id
       WHERE sc.region_code IS NOT NULL
         AND EXISTS (SELECT 1 FROM territories t WHERE t.location_id = s.current_location_id)),
     clusters AS (
       SELECT l.holder_id, c.sscc AS carton, p.sscc AS pallet, l.region_code AS region, count(DISTINCT l.serial_id) AS units,
              (SELECT sh.shipment_no FROM shipment_cartons x JOIN shipments sh ON sh.id = x.shipment_id
               WHERE x.carton_id = c.id ORDER BY sh.shipped_at DESC, sh.id DESC LIMIT 1) AS shipment
       FROM located l JOIN cartons c ON c.id = l.carton_id JOIN pallets p ON p.id = c.pallet_id
       WHERE NOT l.inside GROUP BY l.holder_id, c.id, c.sscc, p.sscc, l.region_code
       HAVING count(DISTINCT l.serial_id) >= $1)
     SELECT loc.code AS distributor, loc.name,
            count(DISTINCT l.serial_id) AS "unitsScanned",
            count(DISTINCT l.serial_id) FILTER (WHERE NOT l.inside) AS "unitsOutside",
            coalesce((SELECT jsonb_agg(jsonb_build_object('shipment', k.shipment, 'pallet', k.pallet, 'carton', k.carton,
                                                          'region', k.region, 'units', k.units) ORDER BY k.units DESC, k.carton)
                      FROM clusters k WHERE k.holder_id = loc.id), '[]') AS "cartonClusters"
     FROM located l JOIN locations loc ON loc.id = l.holder_id
     GROUP BY loc.id, loc.code, loc.name ORDER BY 4 DESC, 1`,
    [minUnitsPerCarton],
  );
  return rows.map((row) => ({
    ...row,
    leakageRate: Math.round((row.unitsOutside / row.unitsScanned) * 1000) / 1000,
    confidence: row.cartonClusters.length > 0 ? 'strong' : row.unitsOutside > 0 ? 'weak' : 'none',
  }));
}

export async function listAnomalies(db: Db) {
  const { rows } = await db.query(
    `SELECT a.type, a.severity, s.code AS serial, l.code AS "lastHolder", a.details, a.occurrences,
            a.first_seen_at AS "firstSeenAt", a.last_seen_at AS "lastSeenAt"
     FROM anomalies a JOIN serials s ON s.id = a.serial_id LEFT JOIN locations l ON l.id = a.location_id
     WHERE a.status = 'open'
     ORDER BY array_position(ARRAY['high', 'medium', 'low'], a.severity), a.last_seen_at DESC LIMIT 200`,
  );
  return rows;
}

export async function listCases(db: Db) {
  const { rows } = await db.query(
    `SELECT c.id, c.type, c.severity, l.code AS location, c.order_id AS "orderId", c.client_txn_id AS "clientTxnId",
            c.serial_code AS serial, c.details, c.created_at AS "createdAt"
     FROM reconciliation_cases c LEFT JOIN locations l ON l.id = c.location_id
     WHERE c.status = 'open'
     ORDER BY array_position(ARRAY['high', 'medium', 'low'], c.severity), c.created_at LIMIT 200`,
  );
  return rows;
}

/** Harus selalu kosong. Bila tidak, ada jalur kode yang mengubah stok di luar aturan. */
export async function stockDrift(db: Db) {
  return (await db.query('SELECT * FROM stock_drift')).rows;
}
