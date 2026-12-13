/**
 * Demo alur inti, poin loyalti, voucher iklan, dan retur lewat HTTP sungguhan, di database sementara.
 * Jalankan: npm run demo
 */
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { startEmbeddedPostgres } from '../src/db/embedded.js';
import { createPool, ensureSchema } from '../src/db/pool.js';
import { createApp } from '../src/http/app.js';
import { seedApiKeys, seedMasterData, supply, type Unit } from '../src/seed.js';

const OAT = { sku: 'FN-OAT-500', barcode: '8990000000017', price: 285_000 };
const SEMARANG = { lat: -6.97, lng: 110.42 };
const MEDAN = { lat: 3.6, lng: 98.67 };

// DATABASE_URL dipakai bila diisi (misalnya docker compose / mesin yang menjalankan sebagai root).
const postgres = process.env.DATABASE_URL ? null : await startEmbeddedPostgres();
const db = createPool(process.env.DATABASE_URL || postgres!.url, 60);
await ensureSchema(db);
await seedMasterData(db);
const keys = await seedApiKeys(db);
const server = createApp(db).listen(0);
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

/** Tiap sistem memakai key miliknya sendiri, seperti nanti di lapangan. */
const roleFor = (path: string): keyof typeof keys =>
  path.startsWith('/api/pos/') ? 'STORE_DEVICE'
  : path.startsWith('/api/marketing/') ? 'MARKETING'
  : path.startsWith('/api/loyalty/') || path === '/api/returns' ? 'CS'
  : 'ADMIN';

async function call(method: 'GET' | 'POST', path: string, body?: unknown, headers: Record<string, string> = {}) {
  const response = await fetch(base + path, {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${keys[roleFor(path)]}`, ...headers },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });
  return { status: response.status, body: await response.json() };
}
const get = async (path: string) => (await call('GET', path)).body;
const post = async (path: string, body: unknown) => (await call('POST', path, body)).body;
const newOrder = (key: string = randomUUID()) =>
  call('POST', '/api/orders', { channel: 'D2C', customerRef: 'demo', lines: [{ sku: OAT.sku, qty: 1 }] }, { 'Idempotency-Key': key });
const pay = (order: { id: string; totalIdr: number }) =>
  post(`/api/orders/${order.id}/pay`, { providerRef: randomUUID(), amountIdr: order.totalIdr, method: 'QRIS' });

const title = (text: string) => console.log(`\n\x1b[1m${text}\x1b[0m\n${'-'.repeat(text.length)}`);
const say = (label: string, value: unknown) => console.log(`  ${label.padEnd(46)} ${value}`);

/** Kasir offline-first minimal. Di perangkat asli, antreannya disimpan di IndexedDB/SQLite. */
class OfflineRegister {
  private outbox: object[] = [];

  sell(unit: Unit) {
    this.outbox.push({
      clientTxnId: randomUUID(), // dibuat sebelum ada koneksi, tidak pernah berubah saat retry
      occurredAt: new Date().toISOString(),
      cashierRef: 'kasir-1',
      payment: { method: 'CASH' },
      items: [{ barcode: OAT.barcode, serial: unit.code, unitPriceIdr: OAT.price }],
    });
  }

  /** `loseResponse` meniru internet putus tepat setelah server selesai memproses. */
  async sync({ loseResponse = false } = {}) {
    const { results } = await post('/api/pos/sync', { store: 'STR-BDG', deviceId: 'tablet-1', transactions: this.outbox });
    if (!loseResponse) this.outbox = [];
    return results;
  }
}

title('ALUR 1. Verifikasi hologram + anti-fraud');
{
  const [unit, unitB] = await supply(db, OAT.sku, 'IDM-SMG', 1, 6);
  const scan = (body: object) => post('/api/verify', body);

  const fake = await scan({ qr: 'MGN-PALSU0000000.deadbeefdeadbeef', deviceId: 'hp-1', ...SEMARANG });
  say('Kode karangan', fake.verdict);
  const shelf = await scan({ qr: unit!.qr, deviceId: 'hp-oknum', ...SEMARANG });
  say('Scan QR di rak (tanpa kode gosok)', `${shelf.verdict}, kepemilikan: ${shelf.ownership}`);
  const owner = await scan({ qr: unit!.qr, pin: unit!.pin, deviceId: 'hp-ibu', ...SEMARANG });
  say('Pembeli menggosok PIN', `${owner.verdict}, status serial: ${owner.serial.status}`);
  await scan({ qr: unitB!.qr, deviceId: 'hp-2', ...SEMARANG });
  const clone = await scan({ qr: unitB!.qr, deviceId: 'hp-3', ...MEDAN });
  say('Serial sama: Semarang, lalu Medan detik itu juga', `${clone.verdict} ${clone.signals}`);

  const trace = await get(`/api/serials/${unit!.code}/trace`);
  say('Jejak unit', trace.history.map((event: { to: string }) => event.to).join(' > '));
  say('Agregasi', `karton ${trace.cartonSscc} > pallet ${trace.palletSscc}`);
}

title('ALUR 2. Alokasi stok di bawah lonjakan order');
{
  await supply(db, OAT.sku, 'WH-JKT', 1, 5);
  const burst = await Promise.all(Array.from({ length: 50 }, () => newOrder()));
  say('50 order serentak untuk 5 unit', `${burst.filter((r) => r.status === 201).length} diterima, ${burst.filter((r) => r.status === 409).length} ditolak (409)`);

  const [first, second] = burst.filter((r) => r.status === 201).map((r) => r.body);
  const paid = await pay(first);
  say('Order dibayar', paid.order.history.map((event: { to: string }) => event.to).join(' > '));
  const done = await post(`/api/orders/${first.id}/fulfill`, {});
  say('Order dipenuhi, unit yang dikirim', done.units.join(', '));
  await post(`/api/orders/${second.id}/cancel`, { reason: 'berubah pikiran' });
  say('Satu order dibatalkan, ATP online menjadi', (await get(`/api/stock/${OAT.sku}`)).atpOnlineTotal);

  const key = randomUUID();
  const [a, b] = [await newOrder(key), await newOrder(key)];
  say('Klik ganda dengan Idempotency-Key sama', a.body.id === b.body.id ? 'satu order yang sama' : 'DOBEL!');
}

title('ALUR 3. POS offline dan split-brain stok');
{
  const [last, other] = await supply(db, OAT.sku, 'STR-BDG', 1, 2);
  const register = new OfflineRegister();
  register.sell(other!);
  await register.sync({ loseResponse: true });
  const [retry] = await register.sync();
  say('Jawaban server hilang, antrean dikirim ulang', `${retry.status} (stok tidak terpotong lagi)`);

  say('Internet toko putus. Kasir menjual unit terakhir', last!.code);
  register.sell(last!);
  const online = (await newOrder()).body;
  await pay(online);
  say('Detik yang sama, order online untuk unit itu', (await get(`/api/orders/${online.id}`)).status);

  const [conflict] = await register.sync();
  say('Toko online lagi, hasil rekonsiliasi', conflict.displacedOrders[0].resolution);
  say('Status order online', (await get(`/api/orders/${online.id}`)).status);
  const [ticket] = (await get('/api/command-center/cases')).filter((item: { orderId: string }) => item.orderId === online.id);
  say('Tiket untuk CS', `${ticket.type}: ${ticket.details.options.join(' / ')}`);
}

title('ALUR 4. Poin loyalti, voucher iklan, dan retur');
{
  const [unit] = await supply(db, OAT.sku, 'STR-BDG', 1, 1);
  const [fromAd] = await supply(db, OAT.sku, 'IDM-SMG', 1, 1);
  const owner = { phone: '081234567890', deviceId: 'hp-ibu' };
  const proof = (item: Unit) => ({ qr: item.qr, pin: item.pin, deviceId: owner.deviceId });

  const register = new OfflineRegister();
  register.sell(unit!); // terjual saat toko offline, jadi server belum tahu
  const claim = await post('/api/loyalty/claim', { ...proof(unit!), phone: owner.phone });
  const account = async () => get(`/api/loyalty/accounts/${claim.accountId}`);
  say('Kode gosok dipakai sebelum toko sync, poinnya', claim.claim);
  await register.sync();
  say('Setelah toko sync, saldo poin', (await account()).balance);

  const redeem = () =>
    call('POST', '/api/loyalty/redeem', { accountId: claim.accountId, points: 100, reward: 'Voucher ongkir' }, { 'Idempotency-Key': 'tukar-1' });
  await Promise.all([redeem(), redeem(), redeem()]);
  say('Tukar 100 poin, tombol ditekan 3 kali, saldo', (await account()).balance);

  await post('/api/marketing/touchpoints', { clickId: 'klik-1', campaign: 'OAT-DES', creative: 'video-a', region: 'SMG' });
  const voucher = await post('/api/marketing/vouchers', { clickId: 'klik-1', phone: owner.phone, consent: true, ...SEMARANG });
  say('Voucher dari iklan, toko terdekat', `${voucher.code}, ${voucher.nearestStore}`);
  const spent = await post('/api/marketing/vouchers/redeem', { voucher: voucher.code, ...proof(fromAd!), ...SEMARANG });
  say('Ditukar dengan scan + kode gosok di kemasan', spent.outcome);
  const today = new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Jakarta' });
  const report = await get(`/api/marketing/attribution?campaign=OAT-DES&from=${today}&to=${today}`);
  say('Unit Indomaret yang terhubung ke iklan', report.vouchers.map((row: { region: string; units: number }) => `${row.region}: ${row.units}`).join(', '));

  const returned = await call(
    'POST', '/api/returns',
    { serial: unit!.code, location: 'STR-BDG', condition: 'SEALED', reason: 'berubah pikiran' }, { 'Idempotency-Key': 'retur-1' },
  );
  say('Diretur sebagai "segel utuh", keputusan sistem', `${returned.body.disposition} (kode gosoknya sudah terpakai)`);
  say('Refund, poin yang dibalik, saldo sekarang', `Rp${returned.body.refundIdr}, ${returned.body.pointsReversed}, ${(await account()).balance}`);
}

title('COMMAND CENTER');
console.table(
  (await get('/api/command-center/stock')).rows.map((row: Record<string, unknown>) => ({
    lokasi: row.location,
    fisik: row.onHand,
    dipesan: row.reserved,
    karantina: row.quarantine,
    ATP: row.atp,
    'jual/hari': row.dailySales,
    'sisa hari': row.daysOfInventory,
    status: row.status,
  })),
);
for (const row of await get('/api/command-center/diversion')) {
  say(`Diversi ${row.distributor}`, `${row.unitsOutside}/${row.unitsScanned} unit di luar wilayah (bukti: ${row.confidence})`);
}
say('Selisih stok vs serial vs ledger vs reservasi', `${(await get('/api/command-center/stock-drift')).length} baris`);

server.close();
server.closeAllConnections();
await db.end();
await postgres?.stop();
