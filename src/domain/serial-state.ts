import { AppError } from '../lib/errors.js';

export const SERIAL_STATUSES = ['produced', 'in_warehouse', 'distributed', 'sold', 'verified', 'returned'] as const;
export type SerialStatus = (typeof SERIAL_STATUSES)[number];

/**
 * Siklus hidup sengaja linear: setiap unit yang sampai ke konsumen punya jejak lengkap.
 * Satu-satunya jalan mundur adalah retur, dan unit retur harus masuk lewat gudang lagi;
 * tidak ada jalan pintas dari 'returned' ke 'sold'. "Karantina" dan "dicurigai" BUKAN
 * status di sini, melainkan atribut terpisah, karena keduanya bisa terjadi di tahap mana
 * pun. Aturan yang sama ditegakkan ulang oleh trigger di db/schema.sql.
 */
const NEXT: Record<SerialStatus, readonly SerialStatus[]> = {
  produced: ['in_warehouse'],
  in_warehouse: ['distributed'],
  distributed: ['sold'],
  sold: ['verified', 'returned'],
  verified: ['returned'],
  returned: ['in_warehouse'],
};

export const canTransitionSerial = (from: SerialStatus, to: SerialStatus): boolean => NEXT[from].includes(to);

export function assertSerialTransition(code: string, from: SerialStatus, to: SerialStatus): void {
  if (!canTransitionSerial(from, to)) {
    throw new AppError(409, 'ILLEGAL_SERIAL_TRANSITION', `Serial ${code} tidak bisa berubah dari ${from} ke ${to}`, {
      from,
      to,
      allowed: NEXT[from],
    });
  }
}
