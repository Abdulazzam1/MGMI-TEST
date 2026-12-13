/*
 * Rumus atribusi iklan (PRODUCT_DEFENSE.md, Kasus 3). Fungsi murni: fakta masuk, angka
 * keluar. Semua angka null bila datanya belum cukup; nol berarti "diukur, hasilnya nol".
 */

/** Scan pemilik atas unit dari satu DC di satu rayon. */
export interface RegionScans {
  dc: string;
  region: string;
  baseline: number;
  period: number;
}

/** Kumulatif sejak awal sampai akhir periode, bukan hanya selama kampanye. */
export interface DcCalibration {
  dc: string;
  ownerScans: number;
  sellIn: number;
}

export interface SellOut {
  region: string;
  ownerScans: number;
  /** null = sell-in DC belum diimpor, jadi scan belum bisa diterjemahkan menjadi penjualan. */
  baselineUnits: number | null;
  periodUnits: number | null;
}

export interface ExperimentPair {
  treatment: string;
  control: string;
}

/**
 * tingkat scan DC = scan pemilik kumulatif ÷ sell-in kumulatif DC itu
 *
 * Kumulatif, karena pesanan DC mendahului penjualannya beberapa minggu; pada jendela
 * panjang selisih itu mengecil. Dibatasi 1: scan melebihi sell-in berarti data sell-in
 * belum lengkap, bukan berarti satu unit dibeli beberapa kali.
 */
export function scanRate({ ownerScans, sellIn }: DcCalibration): number | null {
  return ownerScans > 0 && sellIn > 0 ? Math.min(1, ownerScans / sellIn) : null;
}

/** perkiraan sell-out rayon = Σ per DC (scan pemilik di rayon ÷ tingkat scan DC) */
export function estimateSellOut(scans: RegionScans[], calibrations: DcCalibration[]): SellOut[] {
  const rates = new Map(calibrations.map((calibration) => [calibration.dc, scanRate(calibration)]));
  return [...new Set(scans.map((row) => row.region))].sort().map((region) => {
    const rows = scans.filter((row) => row.region === region);
    const units = (pick: (row: RegionScans) => number) =>
      rows.every((row) => rates.get(row.dc))
        ? rows.reduce((total, row) => total + pick(row) / rates.get(row.dc)!, 0)
        : null;
    return {
      region,
      ownerScans: rows.reduce((total, row) => total + row.period, 0),
      baselineUnits: units((row) => row.baseline),
      periodUnits: units((row) => row.period),
    };
  });
}

/**
 * Selisih-dalam-selisih per pasangan rayon:
 *
 *   unit tambahan = (perubahan di rayon iklan) − (perubahan di rayon pembanding)
 *   lift          = unit tambahan ÷ penjualan yang diperkirakan terjadi TANPA iklan
 *                   dengan "tanpa iklan" = baseline rayon iklan + perubahan di pembanding
 *
 * Kenaikan yang juga terjadi di rayon pembanding (gajian, libur, promo Indomaret sendiri)
 * dengan begitu tidak ikut diklaim sebagai hasil iklan.
 */
export function measureLift(pairs: ExperimentPair[], sellOut: SellOut[]) {
  const find = (region: string) => sellOut.find((row) => row.region === region);
  const results = pairs.map(({ treatment, control }) => {
    const [t, c] = [find(treatment), find(control)];
    if (t?.periodUnits == null || t.baselineUnits == null || c?.periodUnits == null || c.baselineUnits == null) {
      return { treatment, control, incrementalUnits: null, withoutAds: null, lift: null };
    }
    const withoutAds = t.baselineUnits + (c.periodUnits - c.baselineUnits);
    const incrementalUnits = t.periodUnits - withoutAds;
    return { treatment, control, incrementalUnits, withoutAds, lift: ratio(incrementalUnits, withoutAds) };
  });
  // Satu pasangan tanpa data membuat totalnya tidak bermakna, jadi tidak dijumlahkan sebagian.
  const complete = results.length > 0 && results.every((pair) => pair.incrementalUnits !== null);
  const total = (pick: (pair: (typeof results)[number]) => number | null) =>
    complete ? results.reduce((sum, pair) => sum + pick(pair)!, 0) : null;
  const incrementalUnits = total((pair) => pair.incrementalUnits);
  return { pairs: results, incrementalUnits, lift: ratio(incrementalUnits, total((pair) => pair.withoutAds)) };
}

/** iROAS = unit tambahan × margin kotor per unit ÷ belanja iklan di rayon iklan */
export function incrementalRoas(incrementalUnits: number | null, marginPerUnit: number | null, spend: number) {
  return incrementalUnits === null || marginPerUnit === null ? null : ratio(incrementalUnits * marginPerUnit, spend);
}

const ratio = (a: number | null, b: number | null) => (a === null || b === null || b <= 0 ? null : a / b);
