import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { config } from '../config.js';
import type { Db } from '../db/pool.js';
import { AppError } from '../lib/errors.js';
import { findClient, type Client, type Role } from '../services/api-keys.js';

/**
 * Wajib ada di setiap endpoint internal: `allow('WAREHOUSE', 'CS')`. ADMIN selalu boleh.
 * Key dicari ke database di setiap permintaan, jadi pencabutan berlaku seketika.
 */
export const createAllow = (db: Db) => (...roles: Role[]): RequestHandler =>
  async (req, res, next) => {
    const [, key] = /^Bearer (\S+)$/i.exec(req.header('Authorization') ?? '') ?? [];
    const client = key ? await findClient(db, key) : null;
    if (!client) {
      res.setHeader('WWW-Authenticate', 'Bearer');
      throw new AppError(401, 'UNAUTHENTICATED', 'Sertakan header Authorization: Bearer <API key> yang masih berlaku');
    }
    if (client.role !== 'ADMIN' && !roles.includes(client.role)) {
      throw new AppError(403, 'FORBIDDEN', `Role ${client.role} tidak boleh mengakses endpoint ini`);
    }
    res.locals.client = client;
    next();
  };

/** Perangkat kasir hanya boleh bicara atas nama tokonya sendiri. */
export function assertOwnStore(res: Response, store: string): void {
  const client = res.locals.client as Client;
  if (client.role === 'STORE_DEVICE' && client.store !== store) {
    throw new AppError(403, 'WRONG_STORE', `Perangkat ini terdaftar untuk ${client.store}, bukan ${store}`);
  }
}

const WINDOW_MS = 60_000;

/**
 * Pembatas laju untuk endpoint konsumen, yang sengaja publik. Dua hitungan: per perangkat
 * (ketat, tetapi ID-nya bisa dikarang) dan per IP (longgar, karena pelanggan seluler
 * berbagi satu IP). Hitungannya di memori satu proses; bila API dijalankan lebih dari
 * satu instance, pindahkan ke gateway atau Redis.
 */
export function createRateLimit(limits = config.rateLimit): RequestHandler {
  let counts = new Map<string, number>();
  let resetAt = 0;
  return (req: Request, res: Response, next: NextFunction) => {
    const now = Date.now();
    if (now >= resetAt) [counts, resetAt] = [new Map(), now + WINDOW_MS];
    const exceeded = (key: string, max: number) => {
      const seen = (counts.get(key) ?? 0) + 1;
      counts.set(key, seen);
      return seen > max;
    };
    const deviceId = (req.body as { deviceId?: unknown } | undefined)?.deviceId;
    // Keduanya dihitung tanpa hubung singkat, supaya tidak ada yang lolos dari hitungan.
    const blocked = [
      exceeded(`ip:${req.ip}`, limits.perIpPerMinute),
      typeof deviceId === 'string' && exceeded(`device:${deviceId.slice(0, 100)}`, limits.perDevicePerMinute),
    ];
    if (blocked.includes(true)) {
      res.setHeader('Retry-After', String(Math.ceil((resetAt - now) / 1000)));
      throw new AppError(429, 'RATE_LIMITED', 'Terlalu banyak permintaan. Coba lagi sebentar lagi');
    }
    next();
  };
}
