import { describe, expect, it } from 'vitest';
import { config } from '../src/config.js';
import { supply, type Unit } from '../src/seed.js';
import { activatePending, claimPoints, getAccount, redeemPoints, reviewClaim } from '../src/services/loyalty.js';
import { fulfillOrder } from '../src/services/orders.js';
import { verifyScan } from '../src/services/verification.js';
import { count, OAT, paidOrder, PRICE, receipt, serialOf, sync, useDatabase } from './helpers.js';

const db = useDatabase();
const DAY = 24 * 60 * 60_000;
const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000);
const POINTS = PRICE[OAT]! / config.loyalty.rupiahPerPoint;
const IBU = '0812-3456-7890';
const OKNUM = '081999888777';

const claim = (unit: Unit, phone = IBU, deviceId = `hp-${phone}`, at = new Date()) =>
  claimPoints(db, { qr: unit.qr, pin: unit.pin, phone, deviceId }, at);
const earns = () => count(db, 'point_ledger WHERE points > 0');

async function soldUnit(): Promise<Unit> {
  const [unit] = await supply(db, OAT, 'STR-BDG', 1, 1);
  await sync(db, receipt([unit!], { occurredAt: ago(60).toISOString() }));
  return unit!;
}

/** Akun dengan saldo aktif sebanyak satu unit. */
async function accountWithPoints(): Promise<string> {
  return (await claim(await soldUnit())).accountId!;
}

describe('mendapat poin: dua bukti harus bertemu', () => {
  it('unit yang tercatat terjual: poin langsung aktif, dan nomor HP tidak pernah tersimpan', async () => {
    const result = await claim(await soldUnit());

    expect(result).toMatchObject({ claim: 'active', points: { amount: POINTS, status: 'active' } });
    expect(await getAccount(db, result.accountId!)).toMatchObject({ balance: POINTS, pending: 0 });
    const { rows } = await db.query('SELECT phone_hash FROM loyalty_accounts');
    expect(rows).toEqual([{ phone_hash: expect.stringMatching(/^[0-9a-f]{64}$/) }]);
  });

  it('unit dari order online yang sudah dikirim juga bukti jual', async () => {
    const units = await supply(db, OAT, 'WH-JKT', 1, 1);
    const { id } = await paidOrder(db, [{ sku: OAT, qty: 1 }]);
    await fulfillOrder(db, id);
    expect(await claim(units[0]!)).toMatchObject({ claim: 'active' });
  });

  it('scan QR tanpa kode gosok, atau dengan kode yang salah, tidak menghasilkan poin', async () => {
    const unit = await soldUnit();
    await verifyScan(db, { qr: unit.qr, deviceId: 'kasir' });
    const wrong = { ...unit, pin: unit.pin === '000000' ? '111111' : '000000' };
    expect(await claim(wrong, OKNUM)).toMatchObject({ claim: 'not_eligible', accountId: null, points: null });
    expect(await earns()).toBe(0);
  });

  it('menebak PIN lewat klaim poin tetap menghabiskan jatah percobaan', async () => {
    const unit = await soldUnit();
    const wrong = { ...unit, pin: unit.pin === '000000' ? '111111' : '000000' };
    for (let i = 0; i < 5; i++) await claim(wrong, OKNUM);
    expect(await claim(unit, OKNUM)).toMatchObject({ claim: 'not_eligible', verification: { ownership: 'pin_locked' } });
    expect(await claim(unit, IBU)).toMatchObject({ claim: 'active' });
  });

  it('20 klaim bersamaan untuk serial yang sama: tepat satu baris poin', async () => {
    const unit = await soldUnit();
    const results = await Promise.all(Array.from({ length: 20 }, (_, i) => claim(unit, `0812000000${10 + i}`)));
    expect(results.filter((result) => result.claim === 'active')).toHaveLength(1);
    expect(await earns()).toBe(1);
  });

  it('database sendiri menolak poin kedua untuk unit yang sama', async () => {
    await claim(await soldUnit());
    await expect(db.query(
      `INSERT INTO point_ledger (account_id, serial_id, points, status, proof, available_at)
       SELECT account_id, serial_id, 1, 'active', 'sale', now() FROM point_ledger`,
    )).rejects.toMatchObject({ constraint: 'point_one_earn_per_serial' });
  });

  it('mengirim klaim yang sama dua kali mengembalikan poin yang sama', async () => {
    const unit = await soldUnit();
    const first = await claim(unit, '0812 3456 7890', 'hp');
    const again = await claim(unit, '+6281234567890', 'hp'); // penulisan nomor berbeda, orang yang sama
    expect(again).toMatchObject({ claim: 'active', accountId: first.accountId, points: { id: first.points!.id } });
    expect(await earns()).toBe(1);
  });
});

describe('toko offline: klaim mendahului data penjualan', () => {
  it('klaim tertunda lalu aktif sendiri begitu toko sync', async () => {
    const [unit] = await supply(db, OAT, 'STR-BDG', 1, 1);
    const early = await claim(unit!);
    expect(early).toMatchObject({ claim: 'pending', verification: { ownership: 'sale_pending' } });
    expect(await activatePending(db)).toEqual({ activated: 0 }); // belum ada bukti jual

    await sync(db, receipt([unit!], { occurredAt: ago(45).toISOString() }));
    expect(await getAccount(db, early.accountId!)).toMatchObject({ balance: POINTS, pending: 0 });
  });

  it('oknum mengklaim di rak, pembeli mengklaim setelah membeli: poin jatuh ke pembeli saat toko sync', async () => {
    const [unit] = await supply(db, OAT, 'STR-BDG', 1, 1);
    const thief = await claim(unit!, OKNUM, 'hp-oknum', ago(120));
    const buyer = await claim(unit!, IBU, 'hp-ibu', ago(5));
    expect([thief.claim, buyer.claim]).toEqual(['pending', 'queued']);

    await sync(db, receipt([unit!], { occurredAt: ago(30).toISOString() }));

    expect(await getAccount(db, thief.accountId!)).toMatchObject({
      balance: 0, pending: 0, entries: [{ status: 'rejected', rejectedReason: 'CLAIM_BEFORE_SALE' }],
    });
    expect(await getAccount(db, buyer.accountId!)).toMatchObject({ balance: POINTS });
  });

  it('klaim sebelum jam jual gugur, dan pembeli asli tetap bisa mengklaim kapan pun setelahnya', async () => {
    const [unit] = await supply(db, OAT, 'STR-BDG', 1, 1);
    const thief = await claim(unit!, OKNUM, 'hp-oknum', ago(120));
    await sync(db, receipt([unit!], { occurredAt: ago(10).toISOString() }));
    expect(await getAccount(db, thief.accountId!)).toMatchObject({ balance: 0, pending: 0 });
    expect(await claim(unit!)).toMatchObject({ claim: 'active' });
  });

  it('kode gosok dipakai di rak, lalu unitnya terkirim lewat order online: penerima paket tetap mendapat poin', async () => {
    const [unit] = await supply(db, OAT, 'STR-BDG', 1, 1);
    expect(await claim(unit!, OKNUM, 'hp-oknum', ago(120))).toMatchObject({ claim: 'pending' });
    const { id } = await paidOrder(db, [{ sku: OAT, qty: 1 }]);
    await fulfillOrder(db, id);
    expect(await claim(unit!)).toMatchObject({ claim: 'active' });
  });
});

describe('kanal tanpa data penjualan (Indomaret, distributor)', () => {
  it('poin aktif setelah masa tunggu, tidak sebelumnya', async () => {
    const [unit] = await supply(db, OAT, 'IDM-SMG', 1, 1);
    const { accountId, claim: outcome } = await claim(unit!);
    expect(outcome).toBe('pending');
    const wait = config.loyalty.waitingDays * DAY;

    expect(await activatePending(db, new Date(Date.now() + wait - 60_000))).toEqual({ activated: 0 });
    expect(await activatePending(db, new Date(Date.now() + wait + 60_000))).toEqual({ activated: 1 });
    expect(await getAccount(db, accountId!)).toMatchObject({ balance: POINTS, pending: 0 });
  });

  it('batas klaim per akun berlaku walau semuanya dikirim bersamaan', async () => {
    const max = config.loyalty.maxUnprovenClaimsPerMonth;
    const [first, ...units] = await supply(db, OAT, 'IDM-SMG', 1, max + 3);
    await claim(first!);
    // Sudah didaftarkan lebih dulu tanpa klaim, jadi tidak lagi antre di kunci stok yang
    // sama: yang tersisa untuk menjaga batasnya hanya kunci akun.
    for (const unit of units) await verifyScan(db, { qr: unit.qr, pin: unit.pin, deviceId: `hp-${IBU}` });
    const results = await Promise.all(units.map((unit) => claim(unit)));

    expect(results.filter((result) => result.claim === 'pending')).toHaveLength(max - 1);
    const limited = results.findIndex((result) => result.claim === 'monthly_limit');
    expect(limited).toBeGreaterThanOrEqual(0);
    expect((await serialOf(db, units[limited]!.code)).status).toBe('verified'); // kepemilikannya tetap tercatat
    expect(await claim(units[limited]!, IBU, undefined, new Date(Date.now() + 31 * DAY))).toMatchObject({ claim: 'pending' });
  });

  it('orang kedua yang juga memegang kode gosok menahan poin sampai diputuskan CS', async () => {
    const [a, b] = await supply(db, OAT, 'IDM-SMG', 1, 2);
    const afterWait = new Date(Date.now() + (config.loyalty.waitingDays + 1) * DAY);
    const [first, second] = [await claim(a!, OKNUM), await claim(b!, OKNUM)];
    for (const unit of [a!, b!]) expect(await claim(unit, IBU)).toMatchObject({ verification: { signals: ['PIN_REUSED'] } });
    expect(await activatePending(db, afterWait)).toEqual({ activated: 0 });

    await reviewClaim(db, first.points!.id, 'approve', 'struk cocok');
    await reviewClaim(db, second.points!.id, 'reject', 'segel dibuka di rak');
    expect(await getAccount(db, first.accountId!)).toMatchObject({ balance: POINTS, pending: 0 });
    expect(await claim(b!, '081311112222', `hp-${OKNUM}`)).toMatchObject({ claim: 'not_eligible' }); // ganti nomor HP
  });
});

describe('menukar poin', () => {
  const redeem = (accountId: string, points: number, key: string) =>
    redeemPoints(db, key, { accountId, points, reward: 'Voucher ongkir' });

  it('Idempotency-Key yang sama, sepuluh kali bersamaan, hanya tercatat sekali', async () => {
    const accountId = await accountWithPoints();
    const results = await Promise.all(Array.from({ length: 10 }, () => redeem(accountId, 100, 'tukar-1')));
    expect(results.filter((result) => !result.replayed)).toHaveLength(1);
    expect(new Set(results.map((result) => result.response.id)).size).toBe(1);
    expect(await getAccount(db, accountId)).toMatchObject({ balance: POINTS - 100 });
  });

  it('penukaran berbeda yang berebut saldo tidak pernah membuatnya minus', async () => {
    const accountId = await accountWithPoints(); // 285 poin: hanya cukup untuk dua kali 100
    const results = await Promise.allSettled(Array.from({ length: 10 }, (_, i) => redeem(accountId, 100, `tukar-${i}`)));
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(2);
    expect(await getAccount(db, accountId)).toMatchObject({ balance: POINTS - 200 });
  });

  it('melebihi saldo ditolak, dan poin tertunda belum bisa dipakai', async () => {
    const accountId = await accountWithPoints();
    await claim((await supply(db, OAT, 'IDM-SMG', 1, 1))[0]!);
    expect(await getAccount(db, accountId)).toMatchObject({ balance: POINTS, pending: POINTS });
    await expect(redeem(accountId, POINTS + 1, 'k')).rejects.toMatchObject({
      code: 'INSUFFICIENT_POINTS', details: { balance: POINTS },
    });
  });
});
