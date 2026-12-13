/**
 * Uji beban flash sale: N order bersamaan ke SATU SKU lewat HTTP sungguhan.
 *
 *   npm run load-test
 *   npm run load-test -- --orders 5000 --concurrency 100 --stock 500 --pool 20
 *   npm run load-test -- --skus 20      # pembanding: beban sama, tersebar di 20 SKU
 *
 * Server berjalan di proses terpisah supaya tidak berebut CPU dengan penembaknya, dan
 * PostgreSQL bawaan dinyalakan dengan fsync seperti di production. Keluar dengan kode 1
 * bila ada satu saja unit yang terjual berlebih.
 */
import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { startEmbeddedPostgres } from '../src/db/embedded.js';
import { createPool, ensureSchema } from '../src/db/pool.js';
import { createApp } from '../src/http/app.js';
import { seedApiKeys, seedMasterData, supply } from '../src/seed.js';

if (process.env.LOAD_TEST_SERVER) {
  const db = createPool(process.env.DATABASE_URL!, Number(process.env.LOAD_TEST_POOL));
  const server = createApp(db).listen(0, '127.0.0.1', () => process.send!((server.address() as AddressInfo).port));
  process.on('message', () => {
    const { user, system } = process.cpuUsage();
    process.send!((user + system) / 1_000_000);
  });
} else {
  await main();
}

async function main() {
  const { values } = parseArgs({
    options: {
      orders: { type: 'string', default: '2000' },
      concurrency: { type: 'string', default: '50' },
      stock: { type: 'string', default: '500' },
      pool: { type: 'string', default: '20' },
      skus: { type: 'string', default: '1' },
    },
  });
  const [orders, concurrency, stock, pool, skuCount] = [values.orders, values.concurrency, values.stock, values.pool, values.skus]
    .map((value) => {
      const parsed = Number(value);
      if (!Number.isInteger(parsed) || parsed < 1) throw new Error(`Harus bilangan bulat positif, diterima: "${value}"`);
      return parsed;
    }) as [number, number, number, number, number];

  const postgres = process.env.DATABASE_URL ? null : await startEmbeddedPostgres({ durable: true });
  const url = process.env.DATABASE_URL || postgres!.url;
  const db = createPool(url, 5);
  await ensureSchema(db);
  await seedMasterData(db);
  const keys = await seedApiKeys(db);

  const skus = Array.from({ length: skuCount }, (_, i) => `LOAD-${i + 1}`);
  for (const [i, sku] of [...skus, 'WARMUP'].entries()) {
    await db.query('INSERT INTO products (sku, barcode, name, price_idr, gross_margin_idr) VALUES ($1, $2, $1, 100000, 1)', [sku, `LOAD${i}`]);
  }
  const perSku = Math.ceil(stock / skuCount);
  for (const sku of skus) await supply(db, sku, 'WH-JKT', Math.ceil(perSku / 100), Math.min(perSku, 100));
  await supply(db, 'WARMUP', 'WH-JKT', 1, 50);
  // Dibaca dari database: pembulatan karton bisa membuatnya sedikit di atas yang diminta.
  const available = await total("SELECT sum(s.on_hand) FROM stock_levels s JOIN products p ON p.id = s.product_id WHERE p.sku LIKE 'LOAD-%'");

  const server = fork(fileURLToPath(import.meta.url), {
    env: { ...process.env, LOAD_TEST_SERVER: '1', LOAD_TEST_POOL: String(pool), DATABASE_URL: url },
  });
  const [port] = (await once(server, 'message')) as [number];

  async function placeOrder(sku: string) {
    const start = performance.now();
    const response = await fetch(`http://127.0.0.1:${port}/api/orders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${keys.CS}`, 'Idempotency-Key': randomUUID() },
      body: JSON.stringify({ channel: 'D2C', customerRef: 'uji-beban', lines: [{ sku, qty: 1 }] }),
    });
    await response.arrayBuffer();
    return { status: response.status, ms: performance.now() - start };
  }
  async function fire(count: number, pick: (i: number) => string) {
    const results: Awaited<ReturnType<typeof placeOrder>>[] = [];
    let next = 0;
    await Promise.all(Array.from({ length: concurrency }, async () => {
      while (next < count) results.push(await placeOrder(pick(next++)));
    }));
    return results;
  }

  // Pemanasan di SKU lain: koneksi, cache katalog PostgreSQL, dan JIT tidak ikut diukur.
  await fire(Math.max(300, concurrency * 5), () => 'WARMUP');

  // Mencuplik apa yang sedang dikerjakan koneksi server, untuk menunjukkan titik macetnya.
  let samples = 0;
  let waitingForLock = 0;
  let sampling = true;
  const sampler = (async () => {
    while (sampling) {
      const { rows } = await db.query(
        `SELECT count(*) FILTER (WHERE wait_event_type = 'Lock')::int AS locked FROM pg_stat_activity
         WHERE datname = current_database() AND pid <> pg_backend_pid()`);
      samples++;
      waitingForLock += rows[0].locked;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  })();

  const cpuSeconds = async () => {
    server.send('cpu');
    return ((await once(server, 'message')) as [number])[0];
  };
  const cpuBefore = await cpuSeconds();
  const start = performance.now();
  const results = await fire(orders, (i) => skus[i % skus.length]!);
  const seconds = (performance.now() - start) / 1000;
  const cpu = (await cpuSeconds()) - cpuBefore;
  sampling = false;
  await sampler;

  const byStatus = (status: number) => results.filter((result) => result.status === status);
  const accepted = byStatus(201);
  const refused = byStatus(409);
  const other = results.length - accepted.length - refused.length;
  const inDatabase = await total("SELECT count(*) FROM orders o JOIN order_lines l ON l.order_id = o.id JOIN products p ON p.id = l.product_id WHERE p.sku LIKE 'LOAD-%'");
  const reserved = await total("SELECT sum(s.reserved) FROM stock_levels s JOIN products p ON p.id = s.product_id WHERE p.sku LIKE 'LOAD-%'");
  const drift = await total('SELECT count(*) FROM stock_drift');
  const { rows: settings } = await db.query("SELECT current_setting('server_version') AS version, current_setting('fsync') AS fsync");

  console.log(`\nPostgreSQL ${settings[0].version}, fsync=${settings[0].fsync}, pool server ${pool} koneksi, Node ${process.version}`);
  console.log(`${orders} order, ${concurrency} bersamaan, ${skuCount} SKU, stok awal ${available} unit\n`);
  console.table({
    'Durasi (detik)': round(seconds, 2),
    'Throughput (order/detik)': round(results.length / seconds, 0),
    'Diterima (201)': accepted.length,
    'Ditolak, stok habis (409)': refused.length,
    'Jawaban lain (harus 0)': other,
    'Rata-rata koneksi menunggu kunci': `${round(waitingForLock / samples, 1)} dari ${pool}`,
    'CPU proses server (100% = satu inti penuh)': `${round((cpu / seconds) * 100, 0)}%`,
  });
  console.log('Latensi (milidetik):');
  console.table({ semua: latency(results), diterima: latency(accepted), ditolak: latency(refused) });

  const expected = Math.min(orders, available);
  const checks: [string, boolean][] = [
    // Dengan banyak SKU pembagian order tidak selalu pas menghabiskan stok tiap SKU.
    [`diterima ${accepted.length} = min(order, stok) ${expected}`, skuCount === 1 ? accepted.length === expected : accepted.length <= available],
    [`order di database ${inDatabase} = jawaban 201`, inDatabase === accepted.length],
    [`unit dipesan ${reserved} = jawaban 201, stok awal tidak terlampaui`, reserved === accepted.length && reserved <= available],
    [`stock_drift ${drift} baris`, drift === 0],
    [`jawaban di luar 201/409: ${other}`, other === 0],
  ];
  for (const [label, passed] of checks) console.log(`${passed ? 'LULUS' : 'GAGAL'}  ${label}`);
  if (checks.some(([, passed]) => !passed)) process.exitCode = 1;

  server.kill();
  await once(server, 'exit');
  await db.end();
  await postgres?.stop();

  async function total(sql: string): Promise<number> {
    return Number(Object.values((await db.query(sql)).rows[0] as object)[0] ?? 0);
  }
}

function latency(results: { ms: number }[]) {
  const sorted = results.map((result) => result.ms).sort((a, b) => a - b);
  // Nearest-rank: nilai yang benar-benar terukur, bukan interpolasi.
  const at = (p: number) => (sorted.length === 0 ? null : round(sorted[Math.ceil((p / 100) * sorted.length) - 1]!, 1));
  return { p50: at(50), p95: at(95), p99: at(99), maks: at(100) };
}

function round(value: number, digits: number) {
  return Math.round(value * 10 ** digits) / 10 ** digits;
}
