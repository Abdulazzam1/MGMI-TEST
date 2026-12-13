/** Kesalahan yang wajar secara bisnis; kode dan pesannya aman dikirim ke klien. */
export class AppError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
  }
}

/** Keadaan berubah di antara pembacaan dan penguncian: ulangi transaksinya. */
export class RetryableError extends Error {}

export const notFound = (what: string) => new AppError(404, 'NOT_FOUND', `${what} tidak ditemukan`);
