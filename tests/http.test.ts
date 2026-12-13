import type { AddressInfo } from 'node:net';
import { afterAll, beforeEach, expect, it } from 'vitest';
import { createApp } from '../src/http/app.js';
import { seedApiKeys, supply } from '../src/seed.js';
import { getOrder } from '../src/services/orders.js';
import { OAT, paidOrder, useDatabase } from './helpers.js';

const db = useDatabase();
const server = createApp(db).listen(0);
afterAll(() => void server.close());

let auth: Record<string, string>;
beforeEach(async () => {
  auth = { Authorization: `Bearer ${(await seedApiKeys(db)).ADMIN}` };
});

const url = (path: string) => `http://127.0.0.1:${(server.address() as AddressInfo).port}${path}`;
const post = (path: string, body: string | object, headers: Record<string, string> = {}) =>
  fetch(url(path), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...auth, ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });

it('order lewat HTTP: wajib Idempotency-Key, dan kiriman ulang ditandai', async () => {
  await supply(db, OAT, 'WH-JKT', 1, 2);
  const body = { channel: 'D2C', customerRef: 'c-1', lines: [{ sku: OAT, qty: 1 }] };

  expect((await post('/api/orders', body)).status).toBe(400);
  const first = await post('/api/orders', body, { 'Idempotency-Key': 'k-1' });
  const again = await post('/api/orders', body, { 'Idempotency-Key': 'k-1' });

  expect([first.status, again.status]).toEqual([201, 200]);
  expect(again.headers.get('Idempotency-Replayed')).toBe('true');
  expect(await again.json()).toEqual(await first.json());
});

it('stok yang kembali langsung diberikan ke order berbayar yang sedang menunggu', async () => {
  const [unit] = await supply(db, OAT, 'WH-JKT', 1, 1);
  const { id } = await paidOrder(db, [{ sku: OAT, qty: 1 }]);
  const quarantine = (quarantined: boolean) =>
    post('/api/quarantine', { serials: [unit!.code], quarantined, reason: 'cek segel' });

  await quarantine(true);
  expect((await getOrder(db, id)).status).toBe('paid');
  await quarantine(false);
  expect((await getOrder(db, id)).status).toBe('allocated');
});

it('kesalahan dikembalikan sebagai JSON yang bisa dibaca mesin', async () => {
  const invalid = await post('/api/verify', { qr: 'x', deviceId: 'hp', pin: 'abc' });
  expect(invalid.status).toBe(400);
  expect(await invalid.json()).toMatchObject({ error: { code: 'INVALID_REQUEST', details: [{ path: 'pin' }] } });

  expect((await fetch(url('/api/orders/00000000-0000-4000-8000-000000000000'), { headers: auth })).status).toBe(404);
  expect((await fetch(url('/api/tidak-ada'))).status).toBe(404);
  expect(await (await post('/api/verify', '{')).json()).toMatchObject({ error: { code: 'INVALID_JSON' } });
});
