import type { Place } from "./generated.js";

const CELL = 0.5; // degrees
const LAT_CELLS = 180 / CELL;
const LON_CELLS = 360 / CELL;
export const EARTH_RADIUS_KM = 6371.0088;
const KM_PER_DEGREE = (Math.PI * EARTH_RADIUS_KM) / 180;

const latCell = (lat: number) => Math.min(LAT_CELLS - 1, Math.max(0, Math.floor((lat + 90) / CELL)));
const lonCell = (lon: number) => (((Math.floor((lon + 180) / CELL) % LON_CELLS) + LON_CELLS) % LON_CELLS);

/** Great circle distance in kilometres. */
export function distanceKm(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const rad = Math.PI / 180;
  const dLat = (lat2 - lat1) * rad;
  const dLon = (lon2 - lon1) * rad;
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_RADIUS_KM * Math.asin(Math.min(1, Math.sqrt(a)));
}

/** Places bucketed into half-degree cells, for near queries. */
export class Grid {
  private readonly cells = new Map<number, Place[]>();

  constructor(places: readonly Place[]) {
    for (const place of places) {
      const key = latCell(place.location.lat) * LON_CELLS + lonCell(place.location.lon);
      const cell = this.cells.get(key);
      if (cell) cell.push(place);
      else this.cells.set(key, [place]);
    }
  }

  /** Every place in a cell that may lie within `radiusKm` of the point. */
  *candidates(lat: number, lon: number, radiusKm: number): Generator<Place> {
    const dLat = radiusKm / KM_PER_DEGREE;
    const minLat = Math.max(-90, lat - dLat);
    const maxLat = Math.min(90, lat + dLat);
    // A degree of longitude is narrowest at the band's edge nearest a pole,
    // so that edge sets how many degrees the radius spans.
    const cos = Math.cos((Math.max(Math.abs(minLat), Math.abs(maxLat)) * Math.PI) / 180);
    const dLon = cos <= 1e-9 ? 360 : radiusKm / (KM_PER_DEGREE * cos);
    let firstLon = 0;
    let lonSpan = LON_CELLS;
    if (dLon < 180) {
      // Counted without wrapping, so a window that nearly circles the globe
      // still spans all the cells it covers.
      const from = Math.floor((lon - dLon + 180) / CELL);
      const to = Math.floor((lon + dLon + 180) / CELL);
      firstLon = ((from % LON_CELLS) + LON_CELLS) % LON_CELLS;
      lonSpan = Math.min(LON_CELLS, to - from + 1);
    }
    for (let y = latCell(minLat); y <= latCell(maxLat); y++) {
      for (let i = 0; i < lonSpan; i++) {
        const cell = this.cells.get(y * LON_CELLS + ((firstLon + i) % LON_CELLS));
        if (cell) yield* cell;
      }
    }
  }
}
