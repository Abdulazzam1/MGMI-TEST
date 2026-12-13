import { AppError } from '../lib/errors.js';

export const ORDER_STATUSES = ['created', 'paid', 'allocated', 'fulfilled', 'cancelled'] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];

/**
 * allocated -> paid adalah jalur mundur yang disengaja: stok yang sudah dijanjikan
 * ternyata hilang (split-brain POS, unit dikarantina). Pembayaran tetap sah, jadi
 * order kembali mengantre untuk dialokasikan ulang, bukan dibatalkan diam-diam.
 */
const NEXT: Record<OrderStatus, readonly OrderStatus[]> = {
  created: ['paid', 'cancelled'],
  paid: ['allocated', 'cancelled'],
  allocated: ['fulfilled', 'cancelled', 'paid'],
  fulfilled: [],
  cancelled: [],
};

export const canTransitionOrder = (from: OrderStatus, to: OrderStatus): boolean => NEXT[from].includes(to);

export function assertOrderTransition(from: OrderStatus, to: OrderStatus): void {
  if (!canTransitionOrder(from, to)) {
    throw new AppError(409, 'ILLEGAL_ORDER_TRANSITION', `Order tidak bisa berubah dari ${from} ke ${to}`, {
      from,
      to,
      allowed: NEXT[from],
    });
  }
}
