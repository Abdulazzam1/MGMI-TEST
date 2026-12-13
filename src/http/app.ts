import express, { type NextFunction, type Request, type Response } from 'express';
import { z } from 'zod';
import { config } from '../config.js';
import type { Db } from '../db/pool.js';
import { AppError, RetryableError } from '../lib/errors.js';
import * as center from '../services/command-center.js';
import * as loyalty from '../services/loyalty.js';
import * as marketing from '../services/marketing.js';
import * as orders from '../services/orders.js';
import * as pos from '../services/pos.js';
import { createReturn } from '../services/returns.js';
import * as serials from '../services/serials.js';
import { verifyScan } from '../services/verification.js';
import { assertOwnStore, createAllow, createRateLimit } from './guards.js';

const text = z.string().trim().min(1).max(100);
const date = z.iso.date();
const rupiah = z.number().int().nonnegative();
const phone = z.string().trim().regex(/^(\+?62|0)8[\d\s-]{7,14}$/, 'Nomor HP Indonesia, contoh 081234567890');
const pin = z.string().regex(/^\d{6}$/, 'PIN terdiri dari 6 angka');
const verify = z.object({
  qr: text,
  pin: pin.optional(),
  deviceId: text,
  lat: z.number().min(-90).max(90).optional(),
  lng: z.number().min(-180).max(180).optional(),
});

const schemas = {
  batch: z.object({
    batchNo: text, sku: text, producedOn: date, expiresOn: date,
    pallets: z.number().int().min(1).max(20),
    cartonsPerPallet: z.number().int().min(1).max(100),
    unitsPerCarton: z.number().int().min(1).max(200),
  }),
  receipt: z.object({ palletSscc: text, location: text }),
  shipment: z.object({
    shipmentNo: text, from: text, to: text,
    palletSsccs: z.array(text).max(100).optional(),
    cartonSsccs: z.array(text).max(1000).optional(),
  }),
  quarantine: z.object({ serials: z.array(text).min(1).max(1000), quarantined: z.boolean(), reason: text }),
  verify,
  claim: verify.extend({ pin, phone }),
  redeem: z.object({ accountId: z.uuid(), points: z.number().int().min(1).max(10_000_000), reward: text }),
  touchpoint: z.object({
    clickId: text, campaign: text, creative: text, region: text.optional(),
    clickedAt: z.iso.datetime({ offset: true }).optional(),
  }),
  voucher: z.object({
    clickId: text,
    phone,
    consent: z.literal(true, 'Persetujuan pemakaian data wajib diberikan'),
    lat: z.number().min(-90).max(90).optional(),
    lng: z.number().min(-180).max(180).optional(),
  }),
  voucherRedeem: verify.extend({ pin, voucher: text }),
  attribution: z.object({ campaign: text, from: date, to: date })
    .refine((query) => query.from <= query.to, { path: ['to'], message: 'to tidak boleh sebelum from' }),
  claimReview: z.object({ decision: z.enum(['approve', 'reject']), note: text }),
  order: z.object({
    channel: z.enum(['D2C', 'MARKETPLACE']),
    customerRef: text,
    lines: z.array(z.object({ sku: text, qty: z.number().int().min(1).max(1000) })).min(1).max(50),
  }),
  payment: z.object({ providerRef: text, amountIdr: rupiah, method: text }),
  cancel: z.object({ reason: text }),
  return: z.object({ serial: text, location: text, condition: z.enum(['SEALED', 'OPENED', 'DAMAGED']), reason: text }),
  sync: z.object({
    store: text,
    deviceId: text,
    transactions: z.array(z.object({
      clientTxnId: z.uuid(),
      occurredAt: z.iso.datetime({ offset: true }),
      cashierRef: text,
      payment: z.object({ method: text, providerRef: text.optional() }),
      items: z.array(z.object({ barcode: text, serial: text, unitPriceIdr: rupiah })).min(1).max(200),
    })).min(1).max(200),
  }),
  heartbeat: z.object({ store: text, pendingTransactions: z.number().int().nonnegative() }),
  validateUnit: z.object({ store: text, barcode: text, qr: text }),
};

const id = (req: Request) => z.uuid().parse(req.params.id);

function idempotencyKey(req: Request): string {
  const key = req.header('Idempotency-Key');
  if (!key || key.length > 200) {
    throw new AppError(400, 'IDEMPOTENCY_KEY_REQUIRED', 'Header Idempotency-Key wajib diisi');
  }
  return key;
}

/** Jawaban pertama = 201; kiriman ulang dengan kunci sama = 200 berisi jawaban yang sama. */
function sendIdempotent(res: Response, { replayed, response }: { replayed: boolean; response: unknown }) {
  if (replayed) res.setHeader('Idempotency-Replayed', 'true');
  res.status(replayed ? 200 : 201).json(response);
}

/**
 * Setiap endpoint menyebut siapa yang boleh memakainya: `allow(...)` untuk klien ber-key,
 * atau `consumer` untuk yang sengaja publik. tests/auth.test.ts memeriksa semuanya,
 * jadi endpoint baru yang lupa dijaga membuat tes merah.
 */
export function createApp(db: Db, options: { rateLimit?: typeof config.rateLimit } = {}) {
  const app = express();
  const allow = createAllow(db);
  const consumer = createRateLimit(options.rateLimit);
  app.disable('x-powered-by');
  app.set('trust proxy', config.trustProxyHops);
  app.use(express.json({ limit: '1mb' }));

  app.get('/healthz', async (_req, res) => {
    await db.query('SELECT 1');
    res.json({ ok: true });
  });

  // ------------------------------------------------ Pilar A: produksi & hologram --
  // Jawabannya memuat semua kode gosok, jadi bukan untuk petugas gudang.
  app.post('/api/production/batches', allow('ADMIN'), async (req, res) => {
    res.status(201).json(await serials.produceBatch(db, schemas.batch.parse(req.body)));
  });
  app.post('/api/warehouse/receipts', allow('WAREHOUSE'), async (req, res) => {
    const body = schemas.receipt.parse(req.body);
    const receipt = await serials.receivePallet(db, body.palletSscc, body.location);
    await orders.retryPaidOrders(db); // pelanggan yang sudah membayar dan menunggu didahulukan
    res.status(201).json(receipt);
  });
  app.post('/api/shipments', allow('WAREHOUSE'), async (req, res) => {
    const shipment = await serials.shipCartons(db, schemas.shipment.parse(req.body));
    await orders.retryPaidOrders(db);
    res.status(201).json(shipment);
  });
  app.post('/api/quarantine', allow('WAREHOUSE'), async (req, res) => {
    const body = schemas.quarantine.parse(req.body);
    const result = await serials.setQuarantine(db, body.serials, body.quarantined, body.reason);
    if (!body.quarantined) await orders.retryPaidOrders(db);
    res.json(result);
  });
  app.get('/api/serials/:code/trace', allow('WAREHOUSE', 'CS'), async (req, res) => {
    res.json(await serials.traceSerial(db, req.params.code));
  });
  app.post('/api/verify', consumer, async (req, res) => {
    res.json(await verifyScan(db, schemas.verify.parse(req.body)));
  });

  // ------------------------------------------------------- Pilar B: order & stok --
  app.get('/api/stock/:sku', allow('WAREHOUSE', 'CS'), async (req, res) => {
    res.json(await orders.getAvailability(db, req.params.sku));
  });
  app.post('/api/orders', allow('CS'), async (req, res) => {
    sendIdempotent(res, await orders.createOrder(db, idempotencyKey(req), schemas.order.parse(req.body)));
  });
  app.get('/api/orders/:id', allow('WAREHOUSE', 'CS'), async (req, res) => {
    res.json(await orders.getOrder(db, id(req)));
  });
  // Dipanggil gateway pembayaran. CS bisa membatalkan order, tetapi tidak menyatakannya lunas.
  app.post('/api/orders/:id/pay', allow('ADMIN'), async (req, res) => {
    res.json(await orders.payOrder(db, id(req), schemas.payment.parse(req.body)));
  });
  app.post('/api/orders/:id/allocate', allow('WAREHOUSE'), async (req, res) => {
    res.json(await orders.allocateOrder(db, id(req)));
  });
  app.post('/api/orders/:id/fulfill', allow('WAREHOUSE'), async (req, res) => {
    res.json(await orders.fulfillOrder(db, id(req)));
  });
  app.post('/api/orders/:id/cancel', allow('CS'), async (req, res) => {
    res.json(await orders.cancelOrder(db, id(req), schemas.cancel.parse(req.body).reason));
  });

  app.post('/api/returns', allow('WAREHOUSE', 'CS'), async (req, res) => {
    const result = await createReturn(db, idempotencyKey(req), schemas.return.parse(req.body));
    await orders.retryPaidOrders(db);
    sendIdempotent(res, result);
  });

  // -------------------------------------------------------- Pilar C: POS OwnStore --
  app.post('/api/pos/sync', allow('STORE_DEVICE'), async (req, res) => {
    const body = schemas.sync.parse(req.body);
    assertOwnStore(res, body.store);
    res.json(await pos.syncPos(db, body.store, body.deviceId, body.transactions));
  });
  app.post('/api/pos/heartbeat', allow('STORE_DEVICE'), async (req, res) => {
    const body = schemas.heartbeat.parse(req.body);
    assertOwnStore(res, body.store);
    res.json(await pos.heartbeat(db, body.store, body.pendingTransactions));
  });
  app.post('/api/pos/validate-unit', allow('STORE_DEVICE'), async (req, res) => {
    const body = schemas.validateUnit.parse(req.body);
    assertOwnStore(res, body.store);
    res.json(await pos.validateUnit(db, body.store, body.barcode, body.qr));
  });
  app.get('/api/pos/:store/snapshot', allow('STORE_DEVICE'), async (req, res) => {
    assertOwnStore(res, req.params.store);
    res.json(await pos.offlineSnapshot(db, req.params.store));
  });

  // ------------------------------------------------------ Kasus 2: poin loyalti --
  app.post('/api/loyalty/claim', consumer, async (req, res) => {
    res.json(await loyalty.claimPoints(db, schemas.claim.parse(req.body)));
  });
  app.post('/api/loyalty/redeem', allow('CS'), async (req, res) => {
    sendIdempotent(res, await loyalty.redeemPoints(db, idempotencyKey(req), schemas.redeem.parse(req.body)));
  });
  app.get('/api/loyalty/accounts/:id', allow('CS'), async (req, res) => {
    res.json(await loyalty.getAccount(db, id(req)));
  });
  app.post('/api/loyalty/activate-pending', allow('ADMIN'), async (_req, res) => {
    res.json(await loyalty.activatePending(db));
  });
  app.post('/api/loyalty/claims/:id/review', allow('CS'), async (req, res) => {
    const body = schemas.claimReview.parse(req.body);
    res.json(await loyalty.reviewClaim(db, z.coerce.number().int().positive().parse(req.params.id), body.decision, body.note));
  });

  // ---------------------------------------------------- Kasus 3: atribusi iklan --
  app.post('/api/marketing/touchpoints', allow('MARKETING'), async (req, res) => {
    const result = await marketing.recordTouchpoint(db, schemas.touchpoint.parse(req.body));
    res.status(result.recorded ? 201 : 200).json(result);
  });
  app.post('/api/marketing/vouchers', allow('MARKETING'), async (req, res) => {
    res.json(await marketing.issueVoucher(db, schemas.voucher.parse(req.body)));
  });
  app.post('/api/marketing/vouchers/redeem', consumer, async (req, res) => {
    res.json(await marketing.redeemVoucher(db, schemas.voucherRedeem.parse(req.body)));
  });
  app.get('/api/marketing/attribution', allow('MARKETING'), async (req, res) => {
    const { campaign, from, to } = schemas.attribution.parse(req.query);
    res.json(await marketing.attributionReport(db, campaign, from, to));
  });

  // ------------------------------------------------------ Pilar D: command center --
  app.get('/api/command-center/stock', allow('WAREHOUSE', 'CS'), async (_req, res) => {
    res.json(await center.stockOverview(db));
  });
  app.get('/api/command-center/diversion', allow('WAREHOUSE'), async (_req, res) => {
    res.json(await center.diversionReport(db));
  });
  app.get('/api/command-center/anomalies', allow('WAREHOUSE', 'CS'), async (_req, res) => {
    res.json(await center.listAnomalies(db));
  });
  app.get('/api/command-center/cases', allow('WAREHOUSE', 'CS'), async (_req, res) => {
    res.json(await center.listCases(db));
  });
  app.get('/api/command-center/stock-drift', allow('WAREHOUSE'), async (_req, res) => {
    res.json(await center.stockDrift(db));
  });

  app.use((req, _res, next) => next(new AppError(404, 'NOT_FOUND', `${req.method} ${req.path} tidak ada`)));
  app.use(handleError);
  return app;
}

function handleError(error: unknown, _req: Request, res: Response, _next: NextFunction) {
  const reply = (status: number, code: string, message: string, details?: unknown) =>
    res.status(status).json({ error: { code, message, ...(details !== undefined && { details }) } });

  if (error instanceof AppError) return reply(error.status, error.code, error.message, error.details);
  if (error instanceof z.ZodError) {
    const issues = error.issues.map((issue) => ({ path: issue.path.join('.'), message: issue.message }));
    return reply(400, 'INVALID_REQUEST', 'Permintaan tidak valid', issues);
  }
  const { code, type } = error as { code?: string; type?: string };
  if (type === 'entity.parse.failed') return reply(400, 'INVALID_JSON', 'Body bukan JSON yang valid');
  if (type === 'entity.too.large') return reply(413, 'BODY_TOO_LARGE', 'Body terlalu besar');
  // Kunci tidak didapat tepat waktu, atau konflik yang tetap ada setelah diulang.
  if (error instanceof RetryableError || ['55P03', '40P01', '40001'].includes(code ?? '')) {
    res.setHeader('Retry-After', '1');
    return reply(503, 'BUSY', 'Sistem sedang sibuk, silakan coba lagi');
  }
  console.error(error);
  return reply(500, 'INTERNAL', 'Terjadi kesalahan di server');
}
