import type { Place } from "./generated.js";
import { ATTRIBUTION, displayName as displayNameOf } from "./display.js";
import { EARTH_RADIUS_KM, distanceKm } from "./grid.js";
import {
  OpenError,
  isCheckDue,
  markChecked,
  nearArgs,
  noCopy,
  shareUpdates,
  type NearbyPlace,
  type OpenOptions,
  type Places,
  type ReleaseInfo,
  type UpdateFailure,
  type UpdateResult,
} from "./places.js";
import { alongRoute } from "./route.js";
import {
  MAX_UNPACKED_BYTES,
  ReleaseError,
  SUPPORTED_FORMAT_VERSION,
  decodeText,
  downloadsOf,
  encodeText,
  isOlderRelease,
  parseManifest,
  underDownloads,
  type Downloads,
  type Manifest,
  type ManifestFile,
} from "./release.js";
import { SearchIndex, searchLimit, type Searchable } from "./search.js";
import type { ReleaseStorage } from "./storage.js";

/** The database layouts (`layout_version`) this package reads. A release of any other layout is refused. */
export const SUPPORTED_LAYOUT_VERSIONS: readonly number[] = [3];

/** The most bytes the changesets of one update may unpack to, as each is held in memory. They usually come to a few MB. */
const MAX_CHANGESET_UNPACKED_BYTES = 64 * 1024 * 1024;

/** The most changesets one update applies. A longer path downloads the whole database instead. */
export const MAX_CHANGESET_CHAIN = 50;

/** A value bound to a query. */
export type SqlValue = string | number | null;

/** A connection to one database file, open for reading. */
export interface SqliteConnection {
  /** Every row a query answers, as objects keyed by column name. Queries are short, so this is synchronous. */
  all(sql: string, params?: readonly SqlValue[]): Record<string, unknown>[];
  /** Closes the connection. */
  close(): Promise<void>;
}

/** The SQLite database shipped inside the app, so the first launch works with no network. */
export interface BundledDatabase {
  /** The manifest.json of the release the database comes from, as text, bytes or a parsed object. */
  manifest: string | Uint8Array | object;
  /** Copies the bundled database file (unpacked, not gzipped) to `file` in the host's folder. */
  copyTo(file: string): Promise<void>;
}

/**
 * What the SQLite backend needs from the platform: a folder of files, an
 * SQLite library and a way to download. `expoSqliteDatabase()` from
 * `@opencampingdb/places/expo-sqlite` is one. Every `file` is a plain name in
 * the host's folder. `read`, `write` and `remove` are as for any
 * `ReleaseStorage`; `remove` also removes database files.
 */
export interface SqliteHost extends ReleaseStorage {
  /** Opens a database file for reading. Throws when it is missing or is not a database. */
  open(file: string): Promise<SqliteConnection>;
  /**
   * Applies the changesets in order to a database file, in one transaction on
   * a connection of its own that is closed afterwards, with SQLite's defensive
   * mode off, aborting on a conflict where the library lets it (expo-sqlite
   * replaces the row instead). All or nothing: when it throws, the file holds
   * what it held before. The package applies them to a copy of the open file,
   * never to the file it reads, and checks the copy and its release afterwards.
   */
  applyChangesets(file: string, changesets: readonly Uint8Array[]): Promise<void>;
  /**
   * What `PRAGMA quick_check(1)` answers for a database file, which reads all
   * of it. Give it where the library can run it off the app's own thread:
   * without it the package runs the pragma through `open`, which holds up the app meanwhile.
   */
  quickCheck?(file: string): Promise<unknown>;
  /** Copies a file, replacing `to`. */
  copy(from: string, to: string): Promise<void>;
  /** Downloads `url` to `file`, replacing it. Throws when the request fails or answers other than 2xx, or when `signal` stops it. */
  download(url: string, file: string, signal?: AbortSignal): Promise<void>;
  /** The size in bytes and the SHA-256, as lower case hex, of a file. */
  check(file: string): Promise<{ bytes: number; sha256: string }>;
  /** Writes the gunzipped contents of `from` to `to`, a piece at a time, so neither is held whole in memory. Throws once they are more than `limit` bytes, so a file cannot fill the disk. */
  gunzip(from: string, to: string, limit: number): Promise<void>;
  /** The names of the files in the folder. */
  list(): Promise<string[]>;
  /** The database shipped inside the app, if there is one. */
  bundled?: BundledDatabase | undefined;
}

/** What openPlaces shares with the SQLite backend. */
export interface Network {
  get(url: string, signal?: AbortSignal): Promise<Uint8Array>;
  fileUrl(entry: ManifestFile, home: Downloads): string;
  manifestUrl: string;
}

/** The file that names the open database. Written last, so a run stopped half way keeps the last good copy. */
const POINTER_KEY = "database.json";
/** The manifest whose changesets failed to apply: its whole database is taken without trying them again. */
const APPLY_FAILED_KEY = "apply-failed.txt";
/**
 * The manifest whose whole database, downloaded in full and checked, did not
 * hold its release or held one of a format or layout this package does not
 * read, as `<parse or format> <data_version> <database sha256> <format
 * version> <layouts>`, the last two being what this package reads: it is not
 * downloaded again until the manifest changes or the package reads more.
 */
const DATABASE_FAILED_KEY = "database-failed.txt";
/** The database file a read found damaged, for the next launch to replace, with `TRIED` once a check could not. */
const DAMAGED_KEY = "damaged.txt";
const TRIED = " tried";
const isDatabaseFile = (name: string) => /^ocdb-[A-Za-z0-9_-]+\.db$/.test(name);
/** Files this backend makes and may tidy away: databases, their journals and temporary downloads. */
const isOwnFile = (name: string) => /^(ocdb-[A-Za-z0-9_-]+\.db(-journal|-wal|-shm)?|download-.*|changeset-.*)$/.test(name);

let sequence = 0;
const newDatabaseName = () => `ocdb-${Date.now().toString(36)}-${(++sequence).toString(36)}.db`;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** The `release` row of a database. */
interface ReleaseRow {
  data_version: string;
  release: string | null;
  generated: string | null;
  format_version: number;
  format_minor: number;
  layout_version: number;
  licence: string | null;
  attribution: string | null;
}

/** The parts of a manifest the database needs, beyond what `parseManifest` reads. */
interface DatabaseManifest {
  manifest: Manifest;
  layout: number | null;
  database: (ManifestFile & { unpackedBytes?: number }) | null;
  /** The release downloads the database is in, or null when its url is not https. */
  home: Downloads | null;
  changesets: Changeset[];
}

interface Changeset extends ManifestFile {
  from: string;
  to: string;
  day: boolean;
  unpackedBytes?: number;
}

const unpackedOf = (value: unknown): number | undefined => (Number.isSafeInteger(value) && (value as number) >= 0 ? (value as number) : undefined);

function fileOf(value: unknown): ManifestFile | null {
  if (!isRecord(value)) return null;
  const { file, url, sha256, bytes } = value;
  if (typeof file !== "string" || typeof url !== "string" || typeof sha256 !== "string" || !/^[0-9a-f]{64}$/.test(sha256) || !Number.isSafeInteger(bytes) || (bytes as number) < 0) return null;
  return { file, url, sha256, bytes: bytes as number };
}

/**
 * Reads the database entries of a manifest. Changeset entries that are not
 * well formed, or whose url is not under the release downloads the database
 * is in, are left out, so a bad entry cannot send the app to another host or
 * repository.
 */
export function databaseManifest(value: unknown): DatabaseManifest {
  const manifest = parseManifest(value);
  const raw = manifest.raw;
  const layout = Number.isSafeInteger(raw.layout_version) ? (raw.layout_version as number) : null;
  const file = fileOf(raw.database);
  const unpacked = isRecord(raw.database) ? unpackedOf(raw.database.unpacked_bytes) : undefined;
  const database = file ? { ...file, ...(unpacked === undefined ? {} : { unpackedBytes: unpacked }) } : null;
  const home = database ? (downloadsOf(database.url) ?? null) : null;
  const changesets: Changeset[] = [];
  for (const entry of Array.isArray(raw.changesets) ? (raw.changesets as unknown[]) : []) {
    const f = fileOf(entry);
    if (!f || !home || !underDownloads(f.url, home) || !isRecord(entry) || typeof entry.from !== "string" || typeof entry.to !== "string") continue;
    const size = unpackedOf(entry.unpacked_bytes);
    changesets.push({ ...f, from: entry.from, to: entry.to, day: entry.day === true, ...(size === undefined ? {} : { unpackedBytes: size }) });
  }
  return { manifest, layout, database, home, changesets };
}

/**
 * The fewest changesets that lead from `from` to `to`, or null when none do.
 * Of two paths with as few files, the one with more daily changesets wins.
 */
export function changesetPath<C extends { from: string; to: string; day: boolean }>(changesets: readonly C[], from: string, to: string): C[] | null {
  if (from === to) return [];
  const best = new Map<string, { via: C | null; nonDaily: number }>([[from, { via: null, nonDaily: 0 }]]);
  let frontier = [from];
  while (frontier.length > 0 && !best.has(to)) {
    const level = new Map<string, { via: C; nonDaily: number }>();
    for (const at of frontier) {
      const here = best.get(at)!;
      for (const edge of changesets) {
        if (edge.from !== at || best.has(edge.to)) continue;
        const nonDaily = here.nonDaily + (edge.day ? 0 : 1);
        const known = level.get(edge.to);
        if (!known || nonDaily < known.nonDaily) level.set(edge.to, { via: edge, nonDaily });
      }
    }
    for (const [release, step] of level) best.set(release, step);
    frontier = [...level.keys()];
  }
  if (!best.has(to)) return null;
  const path: C[] = [];
  for (let step = best.get(to)!; step.via; step = best.get(step.via.from)!) path.unshift(step.via);
  return path;
}

/**
 * Whether a path is worth applying rather than downloading the whole
 * database: 1 to MAX_CHANGESET_CHAIN files, fewer bytes to download than the
 * database, and, by the sizes the manifest must give, fewer bytes unpacked and
 * at most MAX_CHANGESET_UNPACKED_BYTES.
 */
function takesPath(path: readonly Changeset[], database: ManifestFile & { unpackedBytes?: number }): boolean {
  if (path.length === 0 || path.length > MAX_CHANGESET_CHAIN) return false;
  if (path.reduce((sum, entry) => sum + entry.bytes, 0) >= database.bytes) return false;
  // One whose size is not given could be of any.
  const unpacked = path.reduce((sum, entry) => sum + (entry.unpackedBytes ?? Infinity), 0);
  return unpacked <= MAX_CHANGESET_UNPACKED_BYTES && unpacked < (database.unpackedBytes ?? Infinity);
}

/** Reads and checks a database's `release` row, refusing a format or layout this package does not read. */
function releaseRow(conn: SqliteConnection): ReleaseRow {
  const row = conn.all("SELECT data_version, release, generated, format_version, format_minor, layout_version, licence, attribution FROM release WHERE id = 1")[0];
  if (!row || typeof row.data_version !== "string" || typeof row.format_version !== "number" || typeof row.layout_version !== "number") {
    throw new ReleaseError("parse", "the database has no release row");
  }
  if (row.format_version > SUPPORTED_FORMAT_VERSION) throw new ReleaseError("format", `the database's format_version ${row.format_version} is newer than ${SUPPORTED_FORMAT_VERSION}`);
  if (!SUPPORTED_LAYOUT_VERSIONS.includes(row.layout_version)) throw new ReleaseError("format", `the database's layout_version ${row.layout_version} is not one this package reads`);
  const text = (v: unknown) => (typeof v === "string" ? v : null);
  return {
    data_version: row.data_version,
    release: text(row.release),
    generated: text(row.generated),
    format_version: row.format_version,
    format_minor: typeof row.format_minor === "number" ? row.format_minor : 0,
    layout_version: row.layout_version,
    licence: text(row.licence),
    attribution: text(row.attribution),
  };
}

/**
 * Whether a stored database failed to open because it is not a database this
 * package can read at all (SQLite's own messages for a file that is not a
 * database, is damaged or has no release table) or has no release row, as
 * against for a moment, as "database is locked".
 */
const isBroken = (error: unknown) => (error instanceof ReleaseError && error.problem === "parse") || /not a database|malformed|no such table/i.test(message(error));

/** Whether an error says, in SQLite's words, that the file is not what SQLite wrote, which trying again does not mend. A record's "malformed JSON" is not that. */
const isDamage = (error: unknown) => /not a database|disk image is malformed|malformed database schema/i.test(message(error));

/** One open database file. */
interface Open {
  /** Whether a read has found the file damaged, now or before the app was last closed. */
  damaged?: boolean;
  conn: SqliteConnection;
  file: string;
  release: ReleaseRow;
  source: ReleaseInfo["source"];
  size?: number;
  all?: readonly Place[];
  search?: SearchIndex;
}

/** The longitude and latitude boxes a circle fits in: two when it crosses longitude 180. */
export function boxes(lat: number, lon: number, radiusKm: number): Array<[south: number, west: number, north: number, east: number]> {
  const rad = Math.PI / 180;
  // A little more than the radius, so rounding never drops a place on the edge: the exact distance decides.
  const angle = (radiusKm / EARTH_RADIUS_KM) * (1 + 1e-9) + 1e-12;
  const south = Math.max(-90, lat - angle / rad);
  const north = Math.min(90, lat + angle / rad);
  // A circle over a pole, or one wide enough that its east and west edges meet, takes every longitude.
  const sinAngle = Math.sin(Math.min(angle, Math.PI / 2));
  const cosLat = Math.cos(lat * rad);
  if (south <= -90 || north >= 90 || angle >= Math.PI / 2 || sinAngle >= cosLat) return [[south, -180, north, 180]];
  const dLon = Math.asin(sinAngle / cosLat) / rad;
  const west = lon - dLon;
  const east = lon + dLon;
  if (west < -180) return [[south, west + 360, north, 180], [south, -180, north, east]];
  if (east > 180) return [[south, west, north, 180], [south, -180, north, east - 360]];
  return [[south, west, north, east]];
}

/** Each place in the boxes around a circle: every one in the circle, and some that are not. A place on longitude 180 can come twice. */
function* locate(conn: SqliteConnection, lat: number, lon: number, radiusKm: number, kinds: Iterable<string> | null | undefined, groups: Iterable<string> | null | undefined) {
  let sql = `SELECT id, lat, lon FROM places WHERE lat BETWEEN ? AND ? AND lon BETWEEN ? AND ?`;
  const wanted: string[] = [];
  for (const [column, values] of [["kind", kinds], ['"group"', groups]] as const) {
    if (!values) continue;
    const list = [...values];
    // With `+`, SQLite looks by position. It would otherwise read every place of the kind, which is quicker only for a wide circle.
    sql += ` AND ${radiusKm < 300 ? "+" : ""}${column} IN (${list.map(() => "?").join(", ")})`;
    wanted.push(...list);
  }
  for (const [south, west, north, east] of boxes(lat, lon, radiusKm)) {
    for (const row of conn.all(sql, [south, north, west, east, ...wanted])) {
      if (typeof row.lat === "number" && typeof row.lon === "number" && typeof row.id === "string") yield { id: row.id, location: { lat: row.lat, lon: row.lon } };
    }
  }
}

/** The rows that hold what they should, as every release's do. A damaged one is left out. */
const READABLE = `CASE typeof(record) WHEN 'text' THEN json_valid(record) ELSE 0 END AND typeof(id) = 'text' AND typeof(kind) = 'text' AND typeof("group") = 'text'
      AND typeof(lat) IN ('real', 'integer') AND typeof(lon) IN ('real', 'integer')`;

const OUT_OF_ORDER = "database disk image is malformed: its rows are out of order";

/** What every place is searched by. SQLite finds the few texts wanted in each record: parsing every record takes many times as long. */
function* searchables(conn: SqliteConnection): Generator<Searchable> {
  const sql = `SELECT id, kind, "group", lat, lon, name, json_extract(record, '$.label.text') AS label, json_extract(record, '$.facts.address.suburb') AS suburb,
      json_extract(record, '$.facts.locality.name') AS town, json_extract(record, '$.facts.address.state') AS state
    FROM places WHERE id > ? AND ${READABLE} ORDER BY id LIMIT 5000`;
  for (let last = ""; ; ) {
    // Some at a time, so the rows are not all in memory at once.
    const rows = conn.all(sql, [last]) as unknown as Searchable[];
    yield* rows;
    const next = rows[rows.length - 1];
    if (!next) return;
    // A damaged file can answer rows out of order, which would never end.
    if (next.id <= last) throw new Error(OUT_OF_ORDER);
    last = next.id;
  }
}

class Stop extends Error {
  constructor(
    readonly reason: UpdateFailure,
    message: string,
    /** Whether the disk is full, as against any other failure of storage. */
    readonly full = false,
  ) {
    super(message);
  }
}

/** Runs a step, answering a failure as `reason`. A ReleaseError keeps its own problem. */
async function step<T>(reason: UpdateFailure, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof Stop) throw error;
    if (error instanceof ReleaseError) throw new Stop(error.problem === "format" ? "manifest" : error.problem, error.message);
    const full = isDiskFull(error);
    throw new Stop(full ? "storage" : reason, message(error), full);
  }
}

/** Whether a host's error says the disk is full, in the words of Node, iOS, Android or SQLite. */
function isDiskFull(error: unknown): boolean {
  return /ENOSPC|no space left|not enough (?:free )?space|disk is full/i.test(message(error));
}

/** A downloaded database whose release row is of a format or layout this package does not read. */
class Unsupported extends Error {}

function stopIfAborted(signal?: AbortSignal) {
  if (signal?.aborted) throw new Stop("network", "the update was stopped");
}

/** openPlaces with a SQLite host: see `OpenOptions.sqlite`. */
export async function openSqlitePlaces(options: OpenOptions, host: SqliteHost, net: Network): Promise<Places> {
  /**
   * Opens a database file and reads its release row. Throws a ReleaseError
   * when the row is missing or of a format or layout this package does not
   * read, and the host's error when the file does not open or read.
   */
  async function openOnce(file: string, source: ReleaseInfo["source"]): Promise<Open> {
    const conn = await host.open(file);
    try {
      const opened: Open = { conn, file, release: releaseRow(conn), source };
      opened.conn = {
        all(sql, params) {
          try {
            return conn.all(sql, params);
          } catch (error) {
            if (isDamage(error)) noteDamage(opened);
            throw error;
          }
        },
        close: () => conn.close(),
      };
      return opened;
    } catch (error) {
      await conn.close().catch(() => {});
      throw error;
    }
  }

  /** Remembers that a read found the open file damaged, so that this run's next check, and the next launch, replace it. */
  function noteDamage(o: Open) {
    o.damaged = true;
    if (o === current) void damaged.read().then((noted) => (noted === o.file + TRIED ? undefined : damaged.write(o.file)));
  }

  /** Whether a database's pages all hold together. */
  async function isWhole(file: string): Promise<boolean> {
    try {
      if (host.quickCheck) return (await host.quickCheck(file)) === "ok";
      const conn = await host.open(file);
      try {
        return conn.all("PRAGMA quick_check(1)")[0]?.quick_check === "ok";
      } finally {
        await conn.close().catch(() => {});
      }
    } catch (error) {
      if (isDamage(error)) return false;
      throw error;
    }
  }

  /** `openOnce`, tried a second time when the host fails, as a database that is locked for a moment can make it. */
  async function openFile(file: string, source: ReleaseInfo["source"]): Promise<Open> {
    try {
      return await openOnce(file, source);
    } catch (error) {
      if (error instanceof ReleaseError) throw error;
      return await openOnce(file, source);
    }
  }

  /** What the pointer names, or null when it names nothing. Throws when it is there but cannot be read, tried twice. */
  async function readPointer(): Promise<{ file: string; release: { data_version: string; generated: string | null } | null } | null> {
    const bytes = await host.read(POINTER_KEY).catch(() => host.read(POINTER_KEY));
    if (!bytes) return null;
    try {
      const value = JSON.parse(decodeText(bytes)) as { file?: unknown; data_version?: unknown; generated?: unknown };
      if (typeof value.file !== "string" || !isDatabaseFile(value.file)) return null;
      const release = typeof value.data_version === "string" ? { data_version: value.data_version, generated: typeof value.generated === "string" ? value.generated : null } : null;
      return { file: value.file, release };
    } catch {
      return null;
    }
  }

  // The pointer names the stored file and, from 0.2.0, its release, so a file that later does
  // not open can still be compared with what a manifest offers.
  const writePointer = (file: string, release: ReleaseRow) =>
    host.write(POINTER_KEY, encodeText(JSON.stringify({ file, data_version: release.data_version, generated: release.generated })));

  // Whether the pointer to the open copy could not be written, and the file it then still
  // names: the next check that finds the open copy the latest writes it again.
  let unstored = false;
  let replaced: string | null = null;
  // Whether the pointer could not be read when opening, so a stored copy may be there unseen.
  let unread = false;

  /** Names the open copy for the next launch when that failed before, on a full disk say. */
  async function storeAgain(copy: Open) {
    if (!unstored) return;
    try {
      await writePointer(copy.file, copy.release);
    } catch {
      return; // Still open; the next check tries again.
    }
    unstored = false;
    unread = false;
    if (replaced !== null) await removeQuietly(replaced);
    replaced = null;
  }

  /** Whether the pointer certainly does not name `file`. */
  const isUnnamed = (file: string) =>
    readPointer().then(
      (named) => named?.file !== file,
      () => false,
    );

  async function removeQuietly(file: string) {
    try {
      await host.remove(file);
    } catch {
      // A file left behind takes space; the next open tidies it.
    }
  }

  /** Removes every file of ours but those named in `keep` and the one the pointer names: none while that cannot be read. */
  async function tidy(keep: readonly string[]) {
    let names: string[];
    let named: string | undefined;
    try {
      named = (await readPointer())?.file;
      names = await host.list();
    } catch {
      return;
    }
    const kept = named === undefined ? keep : [...keep, named];
    for (const name of names) if (isOwnFile(name) && !kept.some((file) => name === file || name.startsWith(`${file}-`))) await removeQuietly(name);
  }

  /** A small value kept in a file of the folder, and in memory once read. */
  function remembered(key: string) {
    let value: string | null | undefined;
    return {
      async read(): Promise<string | null> {
        if (value === undefined) {
          try {
            const bytes = await host.read(key);
            value = bytes ? decodeText(bytes) : null;
          } catch {
            value = null;
          }
        }
        return value;
      },
      async write(next: string | null) {
        if (value === next) return;
        value = next;
        try {
          if (next === null) await host.remove(key);
          else await host.write(key, encodeText(next));
        } catch {
          // Kept in memory: at worst the work is tried once more after a restart.
        }
      },
    };
  }
  const damaged = remembered(DAMAGED_KEY);

  // The stored copy, then the bundled one when it is newer.
  let open: Open | null = null;
  // A pointer that cannot be read is not the same as none: a phone not yet unlocked after a
  // restart, say, cannot read it for now. The stored file it names then stays, and stays named.
  const stored = await readPointer().catch(() => {
    unread = true;
    return null;
  });
  // A stored database that is there but did not open, twice, for a reason that may pass (it
  // is locked, say): it may be newer than the bundled copy, so it stays, and stays named, for
  // the next launch to try again. One of a format this package does not read, or that is not a
  // readable database at all, is let go, so the bundled copy is named and the file tidied away.
  let unopened: string | null = null;
  let unopenedRelease: { data_version: string; generated: string | null } | null = null;
  // A damaged copy is replaced without waiting for a check to be due, but only once, or a full
  // disk would mean a download at each launch.
  let damageIsNew = false;
  if (stored) {
    try {
      open = await openFile(stored.file, "storage");
      const noted = await damaged.read();
      damageIsNew = noted === stored.file;
      open.damaged = damageIsNew || noted === stored.file + TRIED;
    } catch (error) {
      const refused = error instanceof ReleaseError && error.problem === "format";
      if (!refused && !isBroken(error) && (await host.list().catch(() => [] as string[])).includes(stored.file)) {
        unopened = stored.file;
        unopenedRelease = stored.release;
      }
    }
  }
  let bundleError: unknown = null;
  if (host.bundled) {
    try {
      const bundled = host.bundled;
      const manifest = databaseManifest(bundled.manifest instanceof Uint8Array ? decodeText(bundled.manifest) : bundled.manifest);
      // Only a bundled copy known to be newer replaces the stored one: never one whose time, or
      // the stored one's, cannot be read. A stored one found damaged gives way to the same release too, once that is seen to be whole.
      const mends = open?.damaged === true && open.release.data_version === manifest.manifest.data_version;
      if (!open || mends || isOlderRelease(open.release, manifest.manifest)) {
        const file = newDatabaseName();
        await bundled.copyTo(file);
        const copy = await openFile(file, "bundled").catch(() => null);
        if (!copy || (mends && !(await isWhole(file).catch(() => false)))) {
          await copy?.conn.close().catch(() => {});
          await removeQuietly(file);
          throw new ReleaseError("parse", "the bundled database could not be read");
        }
        try {
          if (unopened === null && !unread) await writePointer(file, copy.release);
        } catch {
          // Opened all the same; a later check names it, or the next launch copies it again.
          unstored = true;
          replaced = open?.file ?? null;
        }
        if (open) await open.conn.close().catch(() => {});
        open = copy;
      }
    } catch (error) {
      bundleError = error;
    }
  }

  let lastUpdate: UpdateResult | null = null;

  const applyFailed = remembered(APPLY_FAILED_KEY);
  const databaseFailed = remembered(DATABASE_FAILED_KEY);

  /** Downloads a file to `name` and checks its size and SHA-256 against the manifest. */
  async function fetchChecked(entry: ManifestFile, home: Downloads, name: string, signal?: AbortSignal) {
    const url = await step("manifest", async () => net.fileUrl(entry, home));
    await step("network", () => host.download(url, name, signal));
    stopIfAborted(signal);
    const found = await step("storage", () => host.check(name));
    if (found.bytes !== entry.bytes) throw new Stop("checksum", `${entry.file} is ${found.bytes} bytes, the manifest says ${entry.bytes}`);
    if (found.sha256.toLowerCase() !== entry.sha256) throw new Stop("checksum", `${entry.file} has SHA-256 ${found.sha256}, the manifest says ${entry.sha256}`);
  }

  /**
   * Downloads, checks, unpacks and opens the whole database of a manifest.
   * The caller makes it current. A database that checks out against the
   * manifest but does not hold its release, or holds one of a format or
   * layout this package does not read, is remembered under `failedKey`, so
   * it is not downloaded again until the manifest changes. A download that
   * fails its size or SHA-256, as one that stopped short does, is not.
   */
  async function downloadWhole(m: DatabaseManifest, database: NonNullable<DatabaseManifest["database"]>, home: Downloads, failedKey: string, signal?: AbortSignal): Promise<Open> {
    const file = newDatabaseName();
    const DOWNLOAD = `download-${file}.gz`;
    try {
      await fetchChecked(database, home, DOWNLOAD, signal);
      await step("gunzip", () => host.gunzip(DOWNLOAD, file, Math.min(database.unpackedBytes ?? Infinity, MAX_UNPACKED_BYTES)));
      await removeQuietly(DOWNLOAD);
      let next: Open;
      try {
        next = await openFile(file, "download");
      } catch (error) {
        if (!(error instanceof ReleaseError)) throw new Stop("parse", `the downloaded database could not be read: ${message(error)}`);
        if (error.problem === "format") {
          await databaseFailed.write(`format ${failedKey}`);
          throw new Unsupported(error.message);
        }
        await databaseFailed.write(`parse ${failedKey}`);
        throw new Stop("parse", error.message);
      }
      if (next.release.data_version !== m.manifest.data_version) {
        await next.conn.close().catch(() => {});
        await databaseFailed.write(`parse ${failedKey}`);
        throw new Stop("parse", `the downloaded database holds ${next.release.data_version}, the manifest names ${m.manifest.data_version}`);
      }
      try {
        if (!(await step("parse", () => isWhole(file)))) {
          // It may have been damaged on this disk, so with no sound copy to read meanwhile the next check tries again.
          if (current && !current.damaged) await databaseFailed.write(`parse ${failedKey}`);
          throw new Stop("parse", "the downloaded database is damaged");
        }
      } catch (error) {
        await next.conn.close().catch(() => {});
        throw error;
      }
      return next;
    } catch (error) {
      await removeQuietly(DOWNLOAD);
      await removeQuietly(file);
      throw error;
    }
  }

  /** Downloads and checks each changeset on a path, gunzipped. */
  async function fetchPath(path: readonly Changeset[], home: Downloads, signal?: AbortSignal): Promise<Uint8Array[]> {
    const chain: Uint8Array[] = [];
    const run = newDatabaseName().slice(5, -3);
    for (const [i, entry] of path.entries()) {
      const packed = `changeset-${run}-${i}.gz`;
      const unpacked = `changeset-${run}-${i}.bin`;
      try {
        await fetchChecked(entry, home, packed, signal);
        await step("gunzip", () => host.gunzip(packed, unpacked, entry.unpackedBytes ?? MAX_CHANGESET_UNPACKED_BYTES));
        const bytes = await step("storage", () => host.read(unpacked));
        if (!bytes) throw new Stop("storage", `${entry.file} was not kept`);
        chain.push(bytes);
      } finally {
        await removeQuietly(packed);
        await removeQuietly(unpacked);
      }
    }
    return chain;
  }

  /** Whether the run under way found the disk full. */
  let ranOutOfRoom = false;

  /**
   * Fetches the manifest and, when it names a release newer than the open
   * one, or the open one in another layout, moves to that release: by
   * changesets when there is a path, else by the whole database. Never throws.
   */
  async function runUpdate(signal?: AbortSignal): Promise<UpdateResult> {
    let fetched = false;
    ranOutOfRoom = false;
    try {
      const result = await checkOnce(() => (fetched = true), signal);
      lastUpdate = result;
      // A stored file that did not open stays named until an update moves to a newer release:
      // a manifest that offers nothing newer than the open copy says nothing about that file,
      // which may be newer than both (a stale or replayed manifest).
      if (result.status === "updated") {
        unopened = null;
        unopenedRelease = null;
      }
      return result;
    } finally {
      // Not noted when the manifest could not be fetched, or the app stopped the check, so the next open checks again.
      if (fetched && !signal?.aborted) {
        // One that is open but not stored would be downloaded again by the next launch.
        await markChecked(host, ranOutOfRoom || unstored);
      }
    }
  }

  async function checkOnce(onManifest: () => void, signal?: AbortSignal): Promise<UpdateResult> {
    const dataVersion = () => current?.release.data_version ?? "";
    let manifestBytes: Uint8Array;
    try {
      manifestBytes = await net.get(net.manifestUrl, signal);
    } catch (error) {
      return { status: "failed", dataVersion: dataVersion(), reason: "network", message: message(error) };
    }
    onManifest();
    // Before the try, as the next launch may open this copy again even when its replacement worked but could not be named.
    if (current?.damaged) await damaged.write(current.file + TRIED);
    let m: DatabaseManifest;
    try {
      m = databaseManifest(decodeText(manifestBytes));
    } catch (error) {
      if (error instanceof ReleaseError && error.problem === "format") return { status: "format_unsupported", dataVersion: dataVersion(), message: error.message };
      return { status: "failed", dataVersion: dataVersion(), reason: "manifest", message: message(error) };
    }
    if (m.layout === null || !SUPPORTED_LAYOUT_VERSIONS.includes(m.layout)) {
      return { status: "format_unsupported", dataVersion: dataVersion(), message: `layout_version ${String(m.layout)} is not one this package reads (${SUPPORTED_LAYOUT_VERSIONS.join(", ")})` };
    }
    if (!m.database) return { status: "failed", dataVersion: dataVersion(), reason: "manifest", message: "the manifest has no database" };
    if (!m.home) return { status: "failed", dataVersion: dataVersion(), reason: "manifest", message: "the manifest's database url is not https" };
    if (unread) {
      // It may be readable by now, and what it names was passed over: treated as a stored file that did not open.
      const named = await readPointer().catch(() => undefined);
      if (named !== undefined) {
        unread = false;
        unopened = named?.file ?? null;
        unopenedRelease = named?.release ?? null;
      }
    }
    if (current && m.manifest.data_version === current.release.data_version && m.layout === current.release.layout_version && !current.damaged) {
      await storeAgain(current);
      return { status: "up_to_date", dataVersion: dataVersion() };
    }
    // An older release marked latest (a stale, replayed or re-pointed manifest) is never taken:
    // it would bring back what later releases changed or took out.
    if (current && isOlderRelease(m.manifest, current.release)) return { status: "older_release", dataVersion: dataVersion() };
    // Nor, while a copy is open, one no newer than a stored file that did not open: taking it
    // would name it in place of that file. With nothing open, any release beats none.
    if (current && unopenedRelease && (m.manifest.data_version === unopenedRelease.data_version || isOlderRelease(m.manifest, unopenedRelease))) {
      return { status: "older_release", dataVersion: dataVersion() };
    }
    const database = m.database;
    const home = m.home;
    const failedKey = `${m.manifest.data_version} ${database.sha256}`;
    // What this package reads goes in the remembered failure too, so an upgrade that reads more tries again.
    const databaseKey = `${failedKey} ${SUPPORTED_FORMAT_VERSION} ${SUPPORTED_LAYOUT_VERSIONS.join(",")}`;
    let applyError: string | undefined;
    try {
      // Changesets, when the open database is of the manifest's layout and a short enough path leads to the manifest's release.
      const from = current;
      const path = from && !from.damaged && from.release.layout_version === m.layout && (await applyFailed.read()) !== failedKey ? changesetPath(m.changesets, from.release.data_version, m.manifest.data_version) : null;
      let next: Open | null = null;
      if (from && path && takesPath(path, database)) {
        let chain: Uint8Array[] | null = null;
        try {
          chain = await fetchPath(path, home, signal);
        } catch (error) {
          // A damaged changeset would otherwise hold the app on its release until the manifest changes.
          if (!(error instanceof Stop) || (error.reason !== "checksum" && error.reason !== "gunzip")) throw error;
          applyError = error.message;
        }
        stopIfAborted(signal);
        if (chain) {
          // Applied to a copy, so the open file is never written while the app reads it, and
          // stays the last good copy until the new one is checked and named.
          const file = newDatabaseName();
          try {
            await step("storage", () => host.copy(from.file, file));
            try {
              await host.applyChangesets(file, chain);
              // Damage where no change was made would otherwise be copied from release to release.
              if (!(await isWhole(file))) throw new Error("the open database is damaged");
            } catch (error) {
              // A disk that is full or fails says nothing about the changesets, and the whole database would need more room.
              if (isDiskFull(error) || /disk I\/O error/i.test(message(error))) throw new Stop("storage", message(error), isDiskFull(error));
              // An apply that fails once fails the same way again, so this manifest's whole
              // database is taken now and on later runs.
              applyError = message(error);
              await applyFailed.write(failedKey);
            }
            if (applyError === undefined) {
              const applied = await openFile(file, "download").catch(() => null);
              // A chain that led anywhere but the manifest's release starts again from the whole database.
              if (applied && applied.release.data_version === m.manifest.data_version) next = applied;
              else await applied?.conn.close().catch(() => {});
            }
          } finally {
            if (!next) await removeQuietly(file);
          }
        }
      }
      if (!next) {
        const held = await databaseFailed.read();
        const extra = applyError === undefined ? "" : ` (after the changesets did not apply: ${applyError})`;
        if (held === `parse ${databaseKey}`) {
          return { status: "failed", dataVersion: dataVersion(), reason: "parse", message: `an earlier update found this manifest's database is damaged or does not hold ${m.manifest.data_version} (or has no release row), so it is not downloaded again until the manifest changes${extra}` };
        }
        if (held === `format ${databaseKey}`) {
          return { status: "format_unsupported", dataVersion: dataVersion(), message: `an earlier update found this manifest's database is of a format or layout this package does not read, so it is not downloaded again until the manifest changes${extra}` };
        }
        next = await downloadWhole(m, database, home, databaseKey, signal);
      }
      const previous = current;
      current = next;
      let storageError: string | undefined;
      try {
        await writePointer(next.file, next.release);
        unread = false;
      } catch (error) {
        storageError = message(error);
      }
      if (previous) {
        await previous.conn.close().catch(() => {});
        // Kept when the pointer still names it, for the next launch: not when that one was not stored
        // either, unless the pointer names it all the same (its write took effect and then failed) or cannot be read.
        if (storageError === undefined || (unstored && (await isUnnamed(previous.file)))) await removeQuietly(previous.file);
        else replaced = previous.file;
      }
      if (storageError === undefined && replaced !== null) {
        await removeQuietly(replaced);
        replaced = null;
      }
      unstored = storageError !== undefined;
      await applyFailed.write(null);
      await databaseFailed.write(null);
      // Unless a read has found the new one damaged already.
      if (storageError === undefined && (await damaged.read()) !== next.file) await damaged.write(null);
      const why = [applyError === undefined ? null : `the changesets did not apply (${applyError}), so the whole database was downloaded`, storageError ?? null].filter((text) => text !== null);
      const result: UpdateResult = { status: "updated", dataVersion: next.release.data_version, stored: storageError === undefined };
      if (why.length > 0) result.message = why.join("; ");
      return result;
    } catch (error) {
      const extra = applyError === undefined ? "" : ` (after the changesets did not apply: ${applyError})`;
      if (error instanceof Unsupported) return { status: "format_unsupported", dataVersion: dataVersion(), message: error.message + extra };
      const stop = error instanceof Stop ? error : new Stop("parse", message(error));
      ranOutOfRoom = stop.full;
      return { status: "failed", dataVersion: dataVersion(), reason: stop.reason, message: stop.message + extra };
    }
  }

  let current: Open | null = open;
  if (!current) {
    // First, as what a stopped download left behind may be what fills the disk.
    await tidy([]);
    if (options.downloadWhenMissing === false) throw noCopy(unopened !== null || unread ? "the stored copy could not be read for now" : "there is no copy to open", bundleError, "database");
    const result = await runUpdate();
    if (result.status === "format_unsupported") throw new OpenError("format_unsupported", result.message ?? "the release is of a format this package does not read");
    if (result.status === "failed" || !current) {
      const extra = bundleError ? ` (the bundled database could not be read: ${message(bundleError)})` : "";
      throw new OpenError(result.reason ?? "manifest", `no copy to open and the download failed: ${result.message ?? "no copy"}${extra}`);
    }
  }
  const opened: Open = current;
  await tidy([opened.file]);
  const now = () => current ?? opened;

  function parse(record: unknown): Place {
    if (typeof record !== "string") throw new ReleaseError("parse", "a place has no record");
    return JSON.parse(record) as Place;
  }

  /** The first `limit` of the places found. One whose record cannot be read, which no release should hold, is passed over. */
  function readable<T extends { id: string }>(o: Open, found: Iterable<T>, limit: number): Array<Omit<T, "id"> & { place: Place }> {
    const out: Array<Omit<T, "id"> & { place: Place }> = [];
    for (const { id, ...rest } of found) {
      if (out.length >= limit) break;
      const record = o.conn.all("SELECT record FROM places WHERE id = ?", [id])[0]?.record;
      let place: Place | null;
      try {
        place = parse(record);
      } catch {
        continue;
      }
      if (typeof place?.id === "string") out.push({ place, ...rest });
    }
    return out;
  }

  const places: Places = {
    get info() {
      const r = now().release;
      const info: ReleaseInfo = { dataVersion: r.data_version, formatVersion: r.format_version, formatMinor: r.format_minor, source: now().source };
      if (r.release !== null) info.release = r.release;
      if (r.generated !== null) info.generated = r.generated;
      if (r.licence !== null) info.licence = r.licence;
      return info;
    },
    get dataVersion() {
      return now().release.data_version;
    },
    get attribution() {
      return now().release.attribution ?? ATTRIBUTION;
    },
    get lastUpdate() {
      return lastUpdate;
    },
    get size() {
      const o = now();
      o.size ??= Number(o.conn.all("SELECT count(*) AS n FROM places")[0]?.n ?? 0);
      return o.size;
    },
    all() {
      const o = now();
      o.all ??= o.conn.all("SELECT record FROM places ORDER BY id").map((row) => parse(row.record));
      return o.all;
    },
    resolveId(id) {
      const { conn } = now();
      if (conn.all("SELECT id FROM places WHERE id = ?", [id]).length > 0) return id;
      const row = conn.all("SELECT m.merged_into AS id FROM merged m JOIN places p ON p.id = m.merged_into WHERE m.id = ?", [id])[0];
      return typeof row?.id === "string" ? row.id : undefined;
    },
    get(id) {
      const resolved = places.resolveId(id);
      if (resolved === undefined) return undefined;
      const row = now().conn.all("SELECT record FROM places WHERE id = ?", [resolved])[0];
      return row ? parse(row.record) : undefined;
    },
    near(lat, lon, nearOptions = {}) {
      const { radiusKm, limit, kinds, groups } = nearArgs(lat, lon, nearOptions);
      if (limit === 0 || kinds?.size === 0 || groups?.size === 0) return [];
      const o = now();
      const found: Array<{ id: string; distanceKm: number }> = [];
      for (const { id, location } of locate(o.conn, lat, lon, radiusKm, kinds, groups)) {
        const d = distanceKm(lat, lon, location.lat, location.lon);
        if (d <= radiusKm) found.push({ id, distanceKm: d });
      }
      // Sorted on ids and distances alone, so only the records of the places returned are read.
      found.sort((a, b) => a.distanceKm - b.distanceKm || (a.id < b.id ? -1 : 1));
      // Two boxes never overlap, but a place on longitude 180 can be read from both, and then comes twice in a row.
      return readable(o, found.filter((hit, i) => hit.id !== found[i - 1]?.id), limit);
    },
    along(route, alongOptions = {}) {
      const o = now();
      const { kinds, groups } = alongOptions;
      const { found, limit } = alongRoute(route, alongOptions, (centre, radiusKm) => locate(o.conn, centre.lat, centre.lon, radiusKm, kinds, groups));
      return readable(o, found, limit);
    },
    search(text, searchOptions = {}) {
      const limit = searchLimit(searchOptions);
      if (limit === 0) return [];
      const o = now();
      try {
        o.search ??= new SearchIndex(searchables(o.conn));
      } catch (error) {
        if (isDamage(error)) noteDamage(o);
        throw error;
      }
      return readable(o, o.search.search(text, searchOptions), limit);
    },
    displayName(place) {
      return displayNameOf(place);
    },
    update: shareUpdates(runUpdate, options.onUpdate),
  };

  if (opened.source !== "download" && options.update !== false && ((damageIsNew && opened.damaged) || (await isCheckDue(host)))) {
    places.update().catch(() => {
      // update() answers failures; this only keeps a surprise off the console.
    });
  }
  return places;
}

