import { config } from '../config.js';
import { distanceKm, type Point } from '../lib/geo.js';
import type { SerialStatus } from './serial-state.js';

export type SignalType =
  | 'IMPOSSIBLE_TRAVEL'
  | 'MANY_DEVICES'
  | 'NOT_RELEASED'
  | 'QUARANTINED_UNIT'
  | 'PIN_BEFORE_SALE'
  | 'PIN_REUSED'
  | 'PIN_BRUTE_FORCE'
  | 'OUT_OF_TERRITORY';

export interface Signal {
  type: SignalType;
  severity: 'low' | 'medium' | 'high';
  details: Record<string, unknown>;
}

export interface ScanFact {
  deviceId: string;
  at: Date;
  point: Point | null;
}

export type PinResult = 'none' | 'ok' | 'wrong' | 'locked';

export interface ScanContext {
  scan: ScanFact;
  /** Scan sebelumnya atas serial yang sama di dalam jendela waktu. */
  history: ScanFact[];
  status: SerialStatus;
  quarantined: boolean;
  selloutVisible: boolean;
  verifiedDeviceId: string | null;
  pin: PinResult;
  /** null = tidak bisa dinilai (tanpa lokasi, atau pemegang barang tidak punya wilayah). */
  insideTerritory: boolean | null;
}

/** Sinyal yang menandakan QR disalin, bukan sekadar perilaku konsumen yang tidak biasa. */
export const CLONE_SIGNALS: readonly SignalType[] = ['IMPOSSIBLE_TRAVEL', 'MANY_DEVICES'];

/** Fungsi murni: fakta masuk, sinyal keluar. Tanpa database, mudah diuji dan disetel. */
export function evaluateScan(context: ScanContext): Signal[] {
  const { scan, history, status, pin } = context;
  const signals: Signal[] = [];

  const travel = worstTravel(scan, history);
  if (travel) signals.push({ type: 'IMPOSSIBLE_TRAVEL', severity: 'high', details: travel });

  const devices = new Set([scan.deviceId, ...history.map((past) => past.deviceId)]).size;
  if (devices > config.fraud.maxDevices) {
    signals.push({ type: 'MANY_DEVICES', severity: 'medium', details: { devices, windowHours: config.fraud.windowHours } });
  }
  if (status === 'produced' || status === 'in_warehouse') {
    signals.push({ type: 'NOT_RELEASED', severity: 'high', details: { status } });
  }
  if (context.quarantined) signals.push({ type: 'QUARANTINED_UNIT', severity: 'high', details: {} });
  if (pin === 'ok' && status === 'distributed' && context.selloutVisible) {
    signals.push({ type: 'PIN_BEFORE_SALE', severity: 'medium', details: {} });
  }
  if (pin === 'ok' && status === 'verified' && context.verifiedDeviceId !== scan.deviceId) {
    signals.push({ type: 'PIN_REUSED', severity: 'medium', details: {} });
  }
  if (pin === 'locked') signals.push({ type: 'PIN_BRUTE_FORCE', severity: 'medium', details: {} });
  if (context.insideTerritory === false) signals.push({ type: 'OUT_OF_TERRITORY', severity: 'low', details: {} });
  return signals;
}

/** Dibandingkan dengan SEMUA scan di jendela waktu, bukan hanya yang terakhir. */
function worstTravel(scan: ScanFact, history: ScanFact[]) {
  let worst: { distanceKm: number; minutes: number; speedKmh: number } | null = null;
  for (const past of history) {
    if (!scan.point || !past.point) continue;
    const km = distanceKm(scan.point, past.point);
    if (km < config.fraud.minDistanceKm) continue;
    // Minimal 1 detik supaya scan serentak tidak menghasilkan pembagian dengan nol.
    const hours = Math.max(Math.abs(scan.at.getTime() - past.at.getTime()), 1000) / 3_600_000;
    const speed = km / hours;
    if (speed > config.fraud.maxSpeedKmh && speed > (worst?.speedKmh ?? 0)) {
      worst = { distanceKm: Math.round(km), minutes: Math.round(hours * 600) / 10, speedKmh: Math.round(speed) };
    }
  }
  return worst;
}
