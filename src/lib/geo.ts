export interface Point {
  lat: number;
  lng: number;
}

const rad = (degrees: number) => (degrees * Math.PI) / 180;

/** Jarak garis lurus di permukaan bumi (haversine). */
export function distanceKm(a: Point, b: Point): number {
  const h =
    Math.sin(rad(b.lat - a.lat) / 2) ** 2 +
    Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(rad(b.lng - a.lng) / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.min(1, Math.sqrt(h)));
}

export interface Region extends Point {
  code: string;
  name: string;
}

/** Wilayah dengan pusat terdekat. Prototipe; produksi memakai poligon kabupaten (PostGIS). */
export function nearestRegion(point: Point, regions: Region[], maxKm = 200): Region | null {
  let best: Region | null = null;
  let bestKm = maxKm;
  for (const region of regions) {
    const km = distanceKm(point, region);
    if (km <= bestKm) [best, bestKm] = [region, km];
  }
  return best;
}
