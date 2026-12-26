import type { Group, Kind, Place } from "./generated.js";
import { EARTH_RADIUS_KM } from "./grid.js";

/** A point on the Earth, in degrees. */
export interface Point {
  lat: number;
  lon: number;
}

export interface AlongOptions {
  /** How far from the route to look, in kilometres in a straight line. Defaults to 5. */
  withinKm?: number | undefined;
  /** Leaves out the route before this many kilometres from its start: how far the person has come, for example. Defaults to 0. */
  fromKm?: number | undefined;
  /** Only these kinds. */
  kinds?: readonly Kind[] | undefined;
  /** Only these groups, such as `overnight` for places to stay. */
  groups?: readonly Group[] | undefined;
  /** The most places to return, the first along the route. Defaults to 100. */
  limit?: number | undefined;
}

/** A place near a route. */
export interface RoutePlace {
  place: Place;
  /** How far it is from the nearest point of the route, in a straight line. */
  distanceKm: number;
  /** How far along the route that point is, from the route's start. */
  alongKm: number;
}

/** A point of the Earth's surface as a vector of length 1. */
type Vector = readonly [x: number, y: number, z: number];

const RAD = Math.PI / 180;
const vector = ({ lat, lon }: Point): Vector => [Math.cos(lat * RAD) * Math.cos(lon * RAD), Math.cos(lat * RAD) * Math.sin(lon * RAD), Math.sin(lat * RAD)];
const point = ([x, y, z]: Vector): Point => ({ lat: Math.atan2(z, Math.sqrt(x * x + y * y)) / RAD, lon: Math.atan2(y, x) / RAD });
const minus = (a: Vector, b: Vector): Vector => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const times = (a: Vector, by: number): Vector => [a[0] * by, a[1] * by, a[2] * by];
const dot = (a: Vector, b: Vector) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: Vector, b: Vector): Vector => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const size = (a: Vector) => Math.sqrt(dot(a, a));
/** The angle between two unit vectors, exact for points that are close too. */
const angleTo = (a: Vector, b: Vector) => 2 * Math.asin(Math.min(1, size(minus(a, b)) / 2));

/** The point `part` of the way from one point to another, as an angle, along the great circle through both. */
function toward(a: Vector, b: Vector, part: number): Vector {
  const plane = cross(a, minus(b, a));
  const length = size(plane);
  if (length === 0) return a;
  const [start, ahead] = [times(a, Math.cos(part)), times(cross(plane, a), Math.sin(part) / length)];
  return [start[0] + ahead[0], start[1] + ahead[1], start[2] + ahead[2]];
}

/** The part of a great circle between two points of the route. */
interface Leg {
  start: Vector;
  stop: Vector;
  /** Square to the leg's plane and, in that plane, to `start`. Both zero for a leg of no length. */
  normal: Vector;
  ahead: Vector;
  angle: number;
  /** How far along the route the leg starts, as an angle. */
  from: number;
}

/** Legs near each other, and a circle that holds every place within the distance of any of them. */
interface Part {
  centre: Point;
  radiusKm: number;
  first: number;
  /** The leg after its last. */
  end: number;
}

type Nearest = Omit<RoutePlace, "place">;

/** Legs longer than this are cut, and parts reach about this far, or as far as is looked, so the circles stay small. */
const STEP_KM = 25;

/** About 6 mm, as an angle. Two points of the route this close to as near are as near as each other, whatever the rounding. */
const SAME = 1e-9;

/**
 * A route as a line on the Earth, to find how far a place is from it and how
 * far along. The Swift and Kotlin packages measure the same way, so an app
 * finds the same places on every platform. Keep the three in step.
 */
class Route {
  private readonly legs: Leg[] = [];
  readonly parts: Part[] = [];

  /** The route from `fromKm` on. It has no parts when it ends before that. */
  constructor(points: readonly Point[], withinKm: number, fromKm: number) {
    let ends: Vector[] = [];
    let along = 0;
    const from = fromKm / EARTH_RADIUS_KM;
    for (const next of points.map(vector)) {
      const last = ends[ends.length - 1];
      if (!last) {
        ends.push(next);
        continue;
      }
      // Only the last point is kept until the route comes to `from`.
      let start = last;
      let angle = angleTo(last, next);
      if (along < from) {
        if (along + angle < from) {
          along += angle;
          ends = [next];
          continue;
        }
        start = toward(last, next, from - along);
        angle -= from - along;
        along = from;
        ends = [start];
      }
      // More points on the same great circle. Between opposite points of the Earth there is no one great circle to cut.
      const count = Math.ceil((angle * EARTH_RADIUS_KM) / STEP_KM);
      if (count > 1 && size(cross(start, minus(next, start))) > 1e-9) {
        for (let i = 1; i < count; i++) ends.push(toward(start, next, (angle * i) / count));
      }
      ends.push(next);
    }
    // The end itself is on the route, whatever the rounding.
    if (along < from - SAME) return;
    // One point alone is a route too.
    if (ends.length === 1) ends.push(ends[0]!);

    let first = 0;
    let reach = 0;
    const endPart = () => {
      // A place near a leg is as near to one of its ends, or nearer by at most half the leg.
      this.parts.push({ centre: point(ends[first]!), radiusKm: withinKm + reach + STEP_KM / 2, first, end: this.legs.length });
    };
    for (let i = 1; i < ends.length; i++) {
      const [start, stop] = [ends[i - 1]!, ends[i]!];
      const away = angleTo(ends[first]!, stop) * EARTH_RADIUS_KM;
      if (away > Math.max(STEP_KM, withinKm) && this.legs.length > first) {
        endPart();
        first = i - 1;
        reach = 0;
      }
      reach = Math.max(reach, angleTo(ends[first]!, stop) * EARTH_RADIUS_KM);
      // From the difference, which keeps its meaning for points a few centimetres apart.
      const plane = cross(start, minus(stop, start));
      const length = size(plane);
      const normal = length > 0 ? times(plane, 1 / length) : plane;
      const angle = angleTo(start, stop);
      this.legs.push({ start, stop, normal, ahead: cross(normal, start), angle, from: along });
      along += angle;
    }
    endPart();
  }

  /** The nearest point of a part of the route to a place. Of points as near as each other, the first. */
  nearest(place: Point, part: Part): Nearest {
    const at = vector(place);
    let distance = Infinity;
    let best = Infinity;
    let along = 0;
    const consider = (one: number, where: number) => {
      distance = Math.min(distance, one);
      if (one < best - SAME) [best, along] = [one, where];
    };
    for (let i = part.first; i < part.end; i++) {
      const leg = this.legs[i]!;
      const away = minus(at, leg.start);
      // Too far away for any of the leg to be nearer.
      if (size(away) - leg.angle > distance) continue;
      consider(angleTo(leg.start, at), leg.from);
      const beside = Math.atan2(dot(away, leg.ahead), dot(at, leg.start));
      if (beside > 0 && beside < leg.angle) consider(Math.asin(Math.min(1, Math.abs(dot(away, leg.normal)))), leg.from + beside);
    }
    // The end of the last leg, which starts no other.
    const last = this.legs[part.end - 1]!;
    consider(angleTo(last.stop, at), last.from + last.angle);
    return { distanceKm: distance * EARTH_RADIUS_KM, alongKm: along * EARTH_RADIUS_KM };
  }
}

export const isPoint = (value: Point | undefined): boolean =>
  Number.isFinite(value?.lat) && Math.abs(value!.lat) <= 90 && Number.isFinite(value?.lon) && Math.abs(value!.lon) <= 180;

/**
 * The ids of the places near a route, in the order the route passes them.
 * `locate` gives every place in a circle, and may give others and the same one twice.
 * All are returned, for the caller to take the first `limit` it can read.
 */
export function alongRoute(
  route: readonly Point[],
  options: AlongOptions,
  locate: (centre: Point, radiusKm: number) => Iterable<{ id: string; location: Point }>,
): { limit: number; found: Array<Nearest & { id: string }> } {
  const withinKm = options.withinKm ?? 5;
  const fromKm = options.fromKm ?? 0;
  if (route.length === 0) throw new RangeError("along: route must have at least one point");
  // Not `every`, which passes over the holes of an array.
  for (const one of route) if (!isPoint(one)) throw new RangeError("along: each point's lat must be between -90 and 90 and lon between -180 and 180");
  if (!Number.isFinite(withinKm) || withinKm < 0) throw new RangeError("along: withinKm must be a number 0 or more");
  if (!Number.isFinite(fromKm) || fromKm < 0) throw new RangeError("along: fromKm must be a number 0 or more");
  const limit = options.limit ?? 100;
  if (!Number.isInteger(limit) || limit < 0) throw new RangeError("along: limit must be a whole number 0 or more");
  if (limit === 0 || options.kinds?.length === 0 || options.groups?.length === 0) return { limit, found: [] };

  const line = new Route(route, withinKm, fromKm);
  const found = new Map<string, Nearest>();
  for (const part of line.parts) {
    for (const { id, location } of locate(part.centre, part.radiusKm)) {
      const nearest = line.nearest(location, part);
      if (nearest.distanceKm > withinKm) continue;
      const before = found.get(id);
      if (!before || nearest.distanceKm < before.distanceKm - SAME * EARTH_RADIUS_KM) found.set(id, nearest);
    }
  }
  const sorted = [...found].map(([id, nearest]) => ({ id, ...nearest })).sort((a, b) => a.alongKm - b.alongKm || a.distanceKm - b.distanceKm || (a.id < b.id ? -1 : 1));
  return { limit, found: sorted };
}
