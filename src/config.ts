const num = (name: string, fallback: number): number => {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value)) throw new Error(`${name} harus berupa angka, diterima: "${raw}"`);
  return value;
};

const DEV_SECRET = 'dev-only-hologram-secret';

export const config = {
  port: num('PORT', 3000),
  /** Kosong = jalankan PostgreSQL asli yang dibundel npm (tanpa Docker). */
  databaseUrl: process.env.DATABASE_URL ?? '',
  hologramSecret: process.env.HOLOGRAM_SECRET ?? DEV_SECRET,

  /** Batas waktu bayar sebelum stok yang ditahan dilepas kembali. */
  orderHoldMinutes: num('ORDER_HOLD_MINUTES', 15),
  /** Toko tanpa heartbeat selama ini dianggap offline dan tidak dipakai order online. */
  storeOfflineAfterMinutes: num('STORE_OFFLINE_AFTER_MINUTES', 5),
  /** Toleransi selisih jam perangkat POS saat membandingkan waktu jual dan waktu scan. */
  clockSkewMinutes: num('CLOCK_SKEW_MINUTES', 5),

  fraud: {
    /** Di atas kecepatan jelajah pesawat komersial = mustahil satu unit yang sama. */
    maxSpeedKmh: num('FRAUD_MAX_SPEED_KMH', 900),
    /** Jarak di bawah ini diabaikan: galat GPS/Wi-Fi bisa puluhan kilometer. */
    minDistanceKm: num('FRAUD_MIN_DISTANCE_KM', 50),
    /** Jendela riwayat scan yang dibandingkan. */
    windowHours: num('FRAUD_WINDOW_HOURS', 72),
    /** Satu keluarga wajar memakai beberapa HP, belasan HP tidak. */
    maxDevices: num('FRAUD_MAX_DEVICES', 5),
    /** Salah PIN per perangkat per 24 jam. */
    maxPinFailures: num('FRAUD_MAX_PIN_FAILURES', 5),
    /**
     * Salah PIN per serial per 24 jam, dari perangkat mana pun. Sengaja lebih longgar:
     * kalau sama ketatnya, orang iseng di rak bisa mengunci PIN milik calon pembeli.
     * 20 tebakan dari sejuta kemungkinan = peluang 0,002% per hari.
     */
    maxPinFailuresPerSerial: num('FRAUD_MAX_PIN_FAILURES_PER_SERIAL', 20),
  },

  /** Semua angka di sini usulan awal yang harus disetel dengan data nyata. */
  loyalty: {
    /** 1 poin untuk setiap sekian rupiah harga produk. */
    rupiahPerPoint: num('LOYALTY_RUPIAH_PER_POINT', 1000),
    /** Masa tunggu di kanal tanpa data penjualan: waktu bagi klaim ganda untuk muncul. */
    waitingDays: num('LOYALTY_WAITING_DAYS', 7),
    /** Klaim per akun per 30 hari di kanal tanpa data; membatasi hasil memulung kemasan. */
    maxUnprovenClaimsPerMonth: num('LOYALTY_MAX_UNPROVEN_CLAIMS_PER_MONTH', 5),
  },

  /** Hanya untuk endpoint konsumen yang publik: verifikasi, klaim poin, tukar voucher. */
  rateLimit: {
    perDevicePerMinute: num('RATE_LIMIT_PER_DEVICE_PER_MINUTE', 30),
    perIpPerMinute: num('RATE_LIMIT_PER_IP_PER_MINUTE', 300),
  },
  /** Jumlah proxy di depan API. 0 = alamat koneksi dipakai apa adanya, X-Forwarded-For diabaikan. */
  trustProxyHops: num('TRUST_PROXY_HOPS', 0),

  /** Masa berlaku voucher iklan: cukup untuk satu kunjungan belanja berikutnya. */
  voucherDays: num('MARKETING_VOUCHER_DAYS', 14),
};

if (process.env.NODE_ENV === 'production' && config.hologramSecret === DEV_SECRET) {
  throw new Error('HOLOGRAM_SECRET wajib diisi di production');
}
