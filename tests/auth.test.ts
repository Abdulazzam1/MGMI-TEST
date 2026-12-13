import type { AddressInfo } from 'node:net';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/http/app.js';
import { seedApiKeys, supply } from '../src/seed.js';
import { createApiKey } from '../src/services/api-keys.js';
import { count, OAT, receipt, stockOf, useDatabase } from './helpers.js';

const db = useDatabase();
const app = createApp(db);
const server = app.listen(0);
afterAll(() => void server.close());

let keys: Awaited<ReturnType<typeof seedApiKeys>>;
beforeEach(async () => {
  keys = await seedApiKeys(db);
});

const call = (method: string, path: string, key?: string, body?: unknown) =>
  fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(key && { Authorization: `Bearer ${key}` }) },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });
const errorOf = async (response: Response) => [response.status, (await response.json()).error.code];

/** Diambil dari router yang sebenarnya, jadi endpoint baru otomatis ikut diperiksa. */
const routes = app.router.stack.flatMap((layer) =>
  layer.route
    ? layer.route.stack.slice(0, 1).map((handler) => ({ method: handler.method.toUpperCase(), path: layer.route!.path as string }))
    : [],
);
const PUBLIC = ['GET /healthz', 'POST /api/verify', 'POST /api/loyalty/claim', 'POST /api/marketing/vouchers/redeem'];

describe('API key', () => {
  it('semua endpoint selain yang sengaja publik menolak permintaan tanpa key', async () => {
    expect(routes.length).toBeGreaterThan(30);
    const open: string[] = [];
    for (const { method, path } of routes) {
      const response = await call(method, path.replace(/:\w+/g, 'x'), undefined, method === 'POST' ? {} : undefined);
      if (response.status !== 401) open.push(`${method} ${path}`);
    }
    expect(open.sort()).toEqual([...PUBLIC].sort());
  });

  it('key karangan dan key yang dicabut ditolak 401, seketika', async () => {
    const stock = (key: string) => call('GET', `/api/stock/${OAT}`, key);
    await supply(db, OAT, 'WH-JKT', 1, 1);
    expect(await errorOf(await stock('mgmi_karangan'))).toEqual([401, 'UNAUTHENTICATED']);
    expect((await stock(keys.CS)).status).toBe(200);
    await db.query("UPDATE api_keys SET revoked_at = now() WHERE role = 'CS'");
    expect(await errorOf(await stock(keys.CS))).toEqual([401, 'UNAUTHENTICATED']);
  });

  it('database hanya menyimpan hash, bukan key-nya', async () => {
    const { rows } = await db.query('SELECT * FROM api_keys');
    expect(rows).toHaveLength(5);
    for (const key of Object.values(keys)) expect(JSON.stringify(rows)).not.toContain(key);
  });

  it('key perangkat kasir tidak bisa dibuat tanpa toko, dan role lain tidak bisa diberi toko', async () => {
    await expect(createApiKey(db, { name: 'x', role: 'STORE_DEVICE' })).rejects.toMatchObject({ status: 422 });
    await expect(createApiKey(db, { name: 'x', role: 'CS', store: 'STR-BDG' })).rejects.toMatchObject({ status: 422 });
    await expect(db.query("INSERT INTO api_keys (name, key_hash, role) VALUES ('x', 'y', 'STORE_DEVICE')")).rejects.toThrow(/check/);
  });
});

describe('role', () => {
  it('role yang salah ditolak 403, termasuk untuk data yang paling peka', async () => {
    const denied: [role: keyof typeof keys, method: string, path: string][] = [
      ['WAREHOUSE', 'POST', '/api/production/batches'], // jawabannya memuat semua kode gosok
      ['CS', 'POST', '/api/orders/x/pay'], // CS tidak bisa menyatakan order lunas
      ['MARKETING', 'GET', '/api/loyalty/accounts/x'],
      ['WAREHOUSE', 'GET', '/api/marketing/attribution'],
      ['STORE_DEVICE', 'GET', '/api/command-center/stock'],
      ['STORE_DEVICE', 'POST', '/api/quarantine'],
    ];
    for (const [role, method, path] of denied) {
      const response = await call(method, path, keys[role], method === 'POST' ? {} : undefined);
      expect([path, ...(await errorOf(response))]).toEqual([path, 403, 'FORBIDDEN']);
    }
  });

  it('role yang benar dilayani, dan ADMIN boleh semuanya', async () => {
    await supply(db, OAT, 'WH-JKT', 1, 1);
    expect((await call('GET', '/api/command-center/stock-drift', keys.WAREHOUSE)).status).toBe(200);
    expect((await call('GET', '/api/marketing/attribution?campaign=x&from=2026-11-01&to=2026-11-07', keys.MARKETING)).status).toBe(200);
    for (const path of ['/api/command-center/stock', '/api/command-center/cases', '/api/pos/STR-BDG/snapshot']) {
      expect((await call('GET', path, keys.ADMIN)).status).toBe(200);
    }
  });

  it('perangkat toko Bandung tidak bisa berbuat apa pun atas nama toko lain', async () => {
    await db.query(`INSERT INTO locations (code, name, type, region_code, sells_online, last_heartbeat_at)
                    VALUES ('STR-SBY', 'OwnStore Surabaya', 'STORE', 'SBY', true, now() - interval '1 hour')`);
    const [unit] = await supply(db, OAT, 'STR-SBY', 1, 1);
    const sale = { store: 'STR-SBY', deviceId: 'tablet-1', transactions: [receipt([unit!])] };
    const attempts = [
      call('POST', '/api/pos/sync', keys.STORE_DEVICE, sale),
      call('POST', '/api/pos/heartbeat', keys.STORE_DEVICE, { store: 'STR-SBY', pendingTransactions: 0 }),
      call('POST', '/api/pos/validate-unit', keys.STORE_DEVICE, { store: 'STR-SBY', barcode: 'x', qr: unit!.qr }),
      call('GET', '/api/pos/STR-SBY/snapshot', keys.STORE_DEVICE),
    ];
    for (const attempt of attempts) expect(await errorOf(await attempt)).toEqual([403, 'WRONG_STORE']);
    expect(await stockOf(db, OAT, 'STR-SBY')).toMatchObject({ onHand: 1 });
    expect(await count(db, 'pos_transactions')).toBe(0);

    const own = await createApiKey(db, { name: 'tablet-sby', role: 'STORE_DEVICE', store: 'STR-SBY' });
    expect(await (await call('POST', '/api/pos/sync', own, sale)).json()).toMatchObject({ results: [{ status: 'applied' }] });
  });
});

describe('pembatas laju endpoint konsumen', () => {
  // Server sendiri per tes, supaya jendela satu menitnya selalu mulai dari permintaan pertama.
  async function flood(limits: { perDevicePerMinute: number; perIpPerMinute: number }, devices: string[]) {
    const limited = createApp(db, { rateLimit: limits }).listen(0);
    try {
      const responses = [];
      for (const [i, deviceId] of devices.entries()) {
        responses.push(await fetch(`http://127.0.0.1:${(limited.address() as AddressInfo).port}/api/verify`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': `10.0.0.${i}` },
          body: JSON.stringify({ qr: 'MGN-KARANGAN', deviceId }),
        }));
      }
      return responses;
    } finally {
      limited.close();
    }
  }

  it('satu perangkat yang membanjiri ditolak 429, perangkat lain tetap dilayani', async () => {
    const responses = await flood({ perDevicePerMinute: 5, perIpPerMinute: 100 }, [...Array(6).fill('hp-bot'), 'hp-ibu']);
    expect(responses.map((response) => response.status)).toEqual([200, 200, 200, 200, 200, 429, 200]);
    expect(Number(responses[5]!.headers.get('Retry-After'))).toBeGreaterThan(0);
  });

  it('mengganti-ganti ID perangkat, atau mengarang X-Forwarded-For, tetap berhenti di batas per IP', async () => {
    const bots = Array.from({ length: 12 }, (_, i) => `bot-${i}`);
    const responses = await flood({ perDevicePerMinute: 100, perIpPerMinute: 10 }, bots);
    expect(responses.map((response) => response.status)).toEqual([...Array(10).fill(200), 429, 429]);
  });
});
