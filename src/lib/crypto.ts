import { createHash, createHmac, randomInt, timingSafeEqual } from 'node:crypto';
import { config } from '../config.js';

// Crockford base32: tanpa I, L, O, U supaya tidak salah baca saat diketik manual.
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

const hmac = (purpose: string, code: string) =>
  createHmac('sha256', config.hologramSecret).update(`${purpose}:${code}`).digest();

const randomCode = (length: number) => Array.from({ length }, () => ALPHABET[randomInt(ALPHABET.length)]).join('');

/** Acak, bukan berurutan: melihat satu kode tidak memberi petunjuk kode lain. */
export const newSerialCode = () => `MGN-${randomCode(12)}`;

/** Kode voucher iklan, dibuat baru untuk tiap orang. */
export const newVoucherCode = () => `VC-${randomCode(10)}`;

/** Isi QR pada hologram (sisi luar, bisa dilihat siapa saja). */
export const qrPayload = (code: string) => `${code}.${hmac('qr', code).toString('hex').slice(0, 16)}`;

/** Kode gosok 6 digit di bagian dalam segel: bukti kemasan sudah dibuka pemiliknya. */
export const scratchPin = (code: string) => String(hmac('pin', code).readUInt32BE(0) % 1_000_000).padStart(6, '0');

/** Mengembalikan kode serial bila tanda tangannya sah, selain itu null. */
export function parseQr(payload: string): string | null {
  const code = payload.split('.')[0] ?? '';
  return safeEqual(payload, qrPayload(code)) ? code : null;
}

/**
 * Nomor HP sebagai HMAC, bukan hash biasa: ruang nomor HP kecil sehingga SHA-256
 * polos bisa dibalik dengan mencoba semuanya. "0812…", "+62812…", "62812…" = sama.
 */
export const phoneHash = (phone: string) =>
  hmac('phone', phone.replace(/\D/g, '').replace(/^0/, '62')).toString('hex');

export function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

/** Hash yang tidak terpengaruh urutan properti JSON. */
export function payloadHash(value: unknown): string {
  const canonical = JSON.stringify(value, (_key, inner: unknown) =>
    inner && typeof inner === 'object' && !Array.isArray(inner)
      ? Object.fromEntries(Object.entries(inner).sort(([a], [b]) => (a < b ? -1 : 1)))
      : inner,
  );
  return createHash('sha256').update(canonical).digest('hex');
}
