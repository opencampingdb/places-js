import type { Group, Kind, Place } from "./generated.js";
import { ATTRIBUTION, displayName as displayNameOf, type DisplayName } from "./display.js";
import { Grid, distanceKm } from "./grid.js";
import {
  ReleaseError,
  builtInGunzip,
  decodeText,
  downloadsOf,
  encodeText,
  isOlderRelease,
  parseManifest,
  readRelease,
  underDownloads,
  verify,
  type Downloads,
  type Gunzip,
  type LoadedRelease,
  type Manifest,
  type ManifestFile,
  type Readers,
  type ReleaseProblem,
} from "./release.js";
import { alongRoute, type AlongOptions, type Point, type RoutePlace } from "./route.js";
import { SearchIndex, searchLimit, type FoundPlace, type SearchOptions, type Searchable } from "./search.js";
import type { Sha256 } from "./sha256.js";
import { openSqlitePlaces, type SqliteHost } from "./sqlite.js";
import { memoryStorage, type ReleaseStorage } from "./storage.js";

/** Where the data repository publishes the newest release's manifest. */
export const DEFAULT_MANIFEST_URL = "https://github.com/opencampingdb/data/releases/latest/download/manifest.json";

/** The fetch the package uses. `globalThis.fetch` fits, and must follow redirects. */
export type FetchLike = (
  url: string,
  init: { method: "GET"; headers: Record<string, string>; signal?: AbortSignal; credentials?: "omit" },
) => Promise<{ status: number; arrayBuffer(): Promise<ArrayBuffer> }>;

/** A release shipped inside the app, so the first launch works with no network. */
export interface BundledRelease {
  /** The release's manifest.json, as text, bytes or a parsed object. */
  manifest: string | Uint8Array | object;
  /** The release's places.ndjson.gz. */
  places: Uint8Array;
  /** The release's merged.ndjson.gz, when its manifest lists one. */
  merged?: Uint8Array | undefined;
}

export interface OpenOptions {
  /**
   * Where the release is kept between runs. Defaults to memory, which keeps
   * nothing between runs. Open one `Places` per storage at a time.
   */
  storage?: ReleaseStorage | undefined;
  /** A release shipped with the app, or a function that loads one. Read when storage holds nothing newer. */
  bundled?: BundledRelease | (() => Promise<BundledRelease>) | undefined;
  /**
   * Whether `openPlaces` checks for a newer release when it already has a
   * copy. Defaults to true: it opens the copy at once and checks afterwards,
   * at most once an hour (`CHECK_INTERVAL_MS`), or a day after a check that
   * found the disk full or could not store its release, without making the
   * caller wait. A newer release is swapped in when the check finishes, and
   * `onUpdate` hears of it. With false, it makes no request unless it has no
   * copy at all, and the app calls `update()` when it chooses.
   */
  update?: boolean | undefined;
  /**
   * Whether `openPlaces` downloads the latest release when there is no copy
   * at all. Defaults to true. With false it throws an `OpenError` whose
   * reason is `no_copy` instead. With `update` false too, it makes no request.
   */
  downloadWhenMissing?: boolean | undefined;
  /**
   * Called with the result each time a check for a newer release finishes,
   * the one `openPlaces` starts on its own included. Use it to show the new
   * release when `status` is `updated`. An error it throws, or a promise it
   * returns that rejects, is ignored. It may call `update()` to check again. The
   * download `openPlaces` waits for when there is no copy is not passed here:
   * it is in `lastUpdate`.
   */
  onUpdate?: ((result: UpdateResult) => void | Promise<void>) | undefined;
  /** Defaults to `DEFAULT_MANIFEST_URL`. Must be https. */
  manifestUrl?: string | undefined;
  /** Defaults to `globalThis.fetch`. */
  fetch?: FetchLike | undefined;
  /** Defaults to `DecompressionStream`. Pass one where that is missing, as in React Native. */
  gunzip?: Gunzip | undefined;
  /**
   * A SHA-256 digest to check files with, giving the 32 digest bytes. Defaults
   * to `crypto.subtle` where the runtime has it, else plain JavaScript, which
   * takes seconds on a full release in React Native. Pass a native one there,
   * such as expo-crypto's `(bytes) => digest(CryptoDigestAlgorithm.SHA256, bytes)`.
   */
  sha256?: Sha256 | undefined;
  /**
   * Changes a data file's url before it is fetched, for example to fetch
   * through your own server from a web page (GitHub's download links send no
   * CORS headers). The result must still be https. The manifest's own url
   * for the file is checked first: it must be under the release downloads
   * its places file or database is in (see `UpdateResult`).
   */
  rewriteUrl?: (url: string) => string | undefined;
  /**
   * Read the release's SQLite database (`ocdb.sqlite.gz`) instead of its
   * NDJSON files, through this host, such as `expoSqliteDatabase()` from
   * `@opencampingdb/places/expo-sqlite`. The database opens at once with no
   * unpacking or parsing, and updates apply the release's changesets when
   * the manifest offers a path. The host keeps the files and the bundled
   * copy, so `storage`, `bundled`, `gunzip` and `sha256` are not used with it.
   */
  sqlite?: SqliteHost | undefined;
}

/** What `update()` did. */
export interface UpdateResult {
  /**
   * `up_to_date`: the manifest's `data_version` is the one already open, so
   * nothing was downloaded. `older_release`: the manifest names a release
   * made before the open one (an older release marked latest), so nothing
   * was downloaded and the open copy stays. `updated`: a new release was
   * checked, stored and opened. `format_unsupported`: the manifest's `format_version` is newer
   * than this package reads, or, with the SQLite backend, its database's
   * `layout_version` is not one it reads, so the last good copy stays open. `failed`:
   * see `reason`; the last good copy stays open.
   */
  status: "up_to_date" | "updated" | "older_release" | "format_unsupported" | "failed";
  /** The release open after the call. */
  dataVersion: string;
  /** Set when `status` is `failed`. */
  reason?: UpdateFailure;
  /**
   * Set when `status` is `updated`: false when the new release is open but
   * could not be stored (a full disk, say), so the next run starts from the
   * older copy again, unless a later check in this run finds it still the
   * latest and can store it. `message` says why.
   */
  stored?: boolean;
  /**
   * What went wrong, when `status` is `failed` or `format_unsupported`, or
   * `stored` is false. With the SQLite backend it also says when changesets
   * did not apply and the whole database was downloaded instead.
   */
  message?: string;
}

/**
 * Why an update failed. `network`: a request failed, or the server answered
 * other than 2xx, such as 404. For a request made with `fetch`, `message`
 * names the HTTP status (`<url>: HTTP 404`). `manifest`: the manifest could
 * not be read. `checksum`: a file's size or SHA-256 is not the manifest's.
 * `gunzip`, `parse`: a checked file did not decompress or read. `storage`:
 * the new release could not be stored.
 */
export type UpdateFailure = "network" | "manifest" | "checksum" | "gunzip" | "parse" | "storage";

export interface NearOptions {
  /** How far to look, in kilometres. Defaults to 25. */
  radiusKm?: number | undefined;
  /** Only these kinds. */
  kinds?: readonly Kind[] | undefined;
  /** Only these groups, such as `overnight` for places to stay. */
  groups?: readonly Group[] | undefined;
  /** The most places to return, nearest first. Defaults to 50. */
  limit?: number | undefined;
}

export interface NearbyPlace {
  place: Place;
  distanceKm: number;
}

/** What the open release is. */
export interface ReleaseInfo {
  dataVersion: string;
  formatVersion: number;
  formatMinor: number;
  /** The release tag, such as `data-20261202T203104Z`. */
  release?: string;
  /** When the release was made, UTC. */
  generated?: string;
  licence?: string;
  /** Where the open copy came from. */
  source: "download" | "storage" | "bundled";
}

/** An open release. `update()` swaps in a newer one in place. */
export interface Places {
  readonly info: ReleaseInfo;
  readonly dataVersion: string;
  /** The attribution line to show wherever the data appears. */
  readonly attribution: string;
  /** How many places the release holds. */
  readonly size: number;
  /**
   * Every place, in release order (by id with the SQLite backend, which
   * reads and parses them all on the first call: use `near` and `get` where
   * you can).
   */
  all(): readonly Place[];
  /** The place with this id, following a merged id to the place it became. Undefined when the id was removed. */
  get(id: string): Place | undefined;
  /** The id a stored id now points at (itself, or the place it was merged into), or undefined when it was removed. */
  resolveId(id: string): string | undefined;
  /** Places within `radiusKm` of a point, nearest first. */
  near(lat: number, lon: number, options?: NearOptions): NearbyPlace[];
  /**
   * Places near a route, in the order the route passes them. The route is
   * its points in travel order, such as a route service's decoded polyline;
   * between two points it is taken to run straight. A place is given once,
   * at the point of the route nearest to it. One point is a route too. It
   * takes longer the more points the route has and the wider `withinKm` is:
   * tens of thousands of points with 100 km take seconds.
   */
  along(route: readonly Point[], options?: AlongOptions): RoutePlace[];
  /**
   * Places by name, best match first. Every word of `text` must start a word
   * of the place's name, Label, kind, suburb, nearest town or state, in any
   * order: "lake epp", "dump point broome". Capitals, accents and
   * punctuation do not matter, and "Mt" finds "Mount" and "BIG4" finds "Big 4". A match on the name
   * comes before the others, and one that starts with the text before that.
   * The first search of each release reads the words of every place, which
   * can take a few seconds on a phone. Later searches are quick.
   */
  search(text: string, options?: SearchOptions): FoundPlace[];
  /** The place's name, else its Label, else its kind's label. */
  displayName(place: Place): DisplayName;
  /** The result of the last finished check, including the download `openPlaces` waited for and the check it started, or null before one finishes. */
  readonly lastUpdate: UpdateResult | null;
  /**
   * Fetch the manifest and, only when it names a release newer than the
   * open one, download, check, store and open it. Never throws. With the
   * SQLite backend, when a read has found the open database damaged, it
   * downloads the whole database, even of the same release.
   * A call made while another runs gets the running one's result, so the
   * first call's `signal` also stops it for the others. The check
   * `openPlaces` starts has no signal: a call made while it runs cannot stop
   * it.
   */
  update(options?: { signal?: AbortSignal | undefined }): Promise<UpdateResult>;
}

/** Thrown by `openPlaces` when there is no copy to open and none could be, or was to be, downloaded. */
export class OpenError extends Error {
  constructor(
    readonly reason: UpdateFailure | "format_unsupported" | "no_copy",
    message: string,
  ) {
    super(message);
    this.name = "OpenError";
  }
}

/** For `downloadWhenMissing: false`. */
export function noCopy(why: string, bundleError: unknown, bundled: "copy" | "database"): OpenError {
  return new OpenError("no_copy", `${why}, and none is to be downloaded${bundleError ? ` (the bundled ${bundled} could not be read: ${message(bundleError)})` : ""}`);
}

const MANIFEST_KEY = "manifest.json";
const CHECKED_KEY = "last-check.json";
/** The data files written so far: a store removes those the stored manifest does not name. */
const FILES_KEY = "files.json";

/** `openPlaces` checks for a newer release at most this often (one hour, as the data repository asks). `update()` always checks. */
export const CHECK_INTERVAL_MS = 60 * 60 * 1000;
/** How long `openPlaces` waits after a check that found the disk full or left its release open but not stored, as each one downloads the same files. */
const CHECK_INTERVAL_WHEN_FULL_MS = 24 * 60 * 60 * 1000;
const placesKey = (manifest: Manifest) => `places-${manifest.places.sha256}.ndjson.gz`;
const mergedKey = (manifest: Manifest) => (manifest.merged ? `merged-${manifest.merged.sha256}.ndjson.gz` : null);

class FetchFailed extends Error {
  override name = "FetchFailed";
}

interface Open {
  release: LoadedRelease;
  source: ReleaseInfo["source"];
  byId: Map<string, Place>;
  grid: Grid;
  search?: SearchIndex;
}

function index(release: LoadedRelease, source: ReleaseInfo["source"]): Open {
  const byId = new Map<string, Place>();
  for (const place of release.places) byId.set(place.id, place);
  return { release, source, byId, grid: new Grid(release.places) };
}

function* searchables(places: readonly Place[]): Generator<Searchable> {
  for (const { id, kind, group, location, name, label, facts } of places) {
    yield { id, kind, group, lat: location.lat, lon: location.lon, name, label: label?.text, suburb: facts?.address?.suburb, town: facts?.locality?.name, state: facts?.address?.state };
  }
}

/** Whether the last check was long enough ago for `openPlaces` to check again. One still to come, noted before the clock was put right, counts as due. */
export async function isCheckDue(storage: ReleaseStorage): Promise<boolean> {
  try {
    const bytes = await storage.read(CHECKED_KEY);
    const { checked_at, full } = (bytes ? JSON.parse(decodeText(bytes)) : {}) as { checked_at?: unknown; full?: unknown };
    const elapsed = typeof checked_at === "number" ? Date.now() - checked_at : NaN;
    return !(elapsed >= 0 && elapsed < (full === true ? CHECK_INTERVAL_WHEN_FULL_MS : CHECK_INTERVAL_MS));
  } catch {
    return true;
  }
}

/** Notes that a check has finished, and whether for want of room. */
export async function markChecked(storage: ReleaseStorage, full: boolean): Promise<void> {
  try {
    await storage.write(CHECKED_KEY, encodeText(JSON.stringify({ checked_at: Date.now(), ...(full ? { full } : {}) })));
  } catch {
    // Without it the next open checks again, which is harmless.
  }
}

/** Checks `near`'s arguments and fills in its defaults. */
export function nearArgs(lat: number, lon: number, options: NearOptions) {
  if (!Number.isFinite(lat) || lat < -90 || lat > 90 || !Number.isFinite(lon) || lon < -180 || lon > 180) {
    throw new RangeError("near: lat must be between -90 and 90 and lon between -180 and 180");
  }
  const radiusKm = options.radiusKm ?? 25;
  const limit = options.limit ?? 50;
  if (!(radiusKm >= 0) || !Number.isFinite(radiusKm)) throw new RangeError("near: radiusKm must be a number 0 or more");
  if (!Number.isInteger(limit) || limit < 0) throw new RangeError("near: limit must be a whole number 0 or more");
  const kinds = options.kinds ? new Set<string>(options.kinds) : null;
  const groups = options.groups ? new Set<string>(options.groups) : null;
  return { radiusKm, limit, kinds, groups };
}

/** The nearest `limit` places, nearest first, by id where two are as near. */
export function nearest(found: NearbyPlace[], limit: number): NearbyPlace[] {
  found.sort((a, b) => a.distanceKm - b.distanceKm || (a.place.id < b.place.id ? -1 : 1));
  return found.slice(0, limit);
}

/**
 * `update()` over a function that runs one check: a call made while a check
 * runs gets that check's result, and `onUpdate` hears each result once the
 * check has finished.
 */
export function shareUpdates(run: (signal?: AbortSignal) => Promise<UpdateResult>, onUpdate: OpenOptions["onUpdate"]): Places["update"] {
  let running: Promise<UpdateResult> | null = null;
  return (updateOptions = {}) => {
    if (!running) {
      running = run(updateOptions.signal)
        .finally(() => {
          running = null;
        })
        .then((result) => {
          // After `running` is cleared, so a handler that calls update() starts a new check.
          try {
            const handled = onUpdate?.(result);
            if (handled && typeof handled.then === "function") handled.then(undefined, () => {});
          } catch {
            // The app's own handler failing must not change what update() answers.
          }
          return result;
        });
    }
    return running;
  };
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** React Native keeps and sends the host's cookies unless told not to, which would tell one device's requests from another's. Browsers send none to another site, servers keep none, and some of those refuse the setting. */
const withoutCookies = (): { credentials?: "omit" } => ((globalThis as { navigator?: { product?: string } }).navigator?.product === "ReactNative" ? { credentials: "omit" } : {});

/**
 * Open the newest Open Camping DB release a Connecting app can read. With a
 * copy in storage or bundled with the app, it opens the newer of the two at
 * once and then checks GitHub for a newer release without waiting for it
 * (see `update` and `onUpdate`). With no copy at all, it downloads the latest
 * release and waits for it, and throws `OpenError` if that fails.
 */
export async function openPlaces(options: OpenOptions = {}): Promise<Places> {
  const storage = options.storage ?? memoryStorage();
  const manifestUrl = options.manifestUrl ?? DEFAULT_MANIFEST_URL;
  if (typeof manifestUrl !== "string" || !downloadsOf(manifestUrl)) throw new TypeError("openPlaces: manifestUrl must be https");
  const fetchFn: FetchLike | undefined = options.fetch ?? (typeof globalThis.fetch === "function" ? (globalThis.fetch.bind(globalThis) as unknown as FetchLike) : undefined);
  const rewrite = options.rewriteUrl ?? ((url: string) => url);

  async function get(url: string, signal?: AbortSignal): Promise<Uint8Array> {
    if (!fetchFn) throw new FetchFailed("this runtime has no fetch, so pass a fetch option");
    let res: Awaited<ReturnType<FetchLike>>;
    try {
      res = await fetchFn(url, { method: "GET", headers: { accept: "*/*" }, ...(signal ? { signal } : {}), ...withoutCookies() });
    } catch (error) {
      throw new FetchFailed(`${url}: ${message(error)}`);
    }
    if (res.status < 200 || res.status > 299) throw new FetchFailed(`${url}: HTTP ${res.status}`);
    try {
      return new Uint8Array(await res.arrayBuffer());
    } catch (error) {
      throw new FetchFailed(`${url}: ${message(error)}`);
    }
  }

  /**
   * The url to fetch a file from. The manifest's url for it must be under
   * `home`, the release downloads of the manifest's places file or database,
   * so a bad entry cannot send the app to another host or repository.
   */
  function fileUrl(entry: ManifestFile, home: Downloads): string {
    if (!underDownloads(entry.url, home)) throw new ReleaseError("manifest", `${entry.file} url is not https under the release downloads the manifest's files are in`);
    const url = rewrite(entry.url);
    // Checked as text, not with URL, whose support varies across React Native versions.
    if (typeof url !== "string" || !/^https:\/\/[^\s/?#]+[^\s]*$/i.test(url)) throw new ReleaseError("manifest", `${entry.file} url is not https`);
    return url;
  }

  const textOf = (value: string | Uint8Array | object) => (value instanceof Uint8Array ? decodeText(value) : value);

  if (options.sqlite) {
    if (options.storage || options.bundled || options.gunzip || options.sha256) {
      throw new TypeError("openPlaces: with sqlite, the host keeps the files and the bundled copy, so do not pass storage, bundled, gunzip or sha256");
    }
    return openSqlitePlaces(options, options.sqlite, { get, fileUrl, manifestUrl });
  }

  const gunzip = options.gunzip ?? builtInGunzip();
  if (!gunzip) throw new TypeError("openPlaces: this runtime has no DecompressionStream, so pass a gunzip option");
  const readers: Readers = { gunzip, sha256: options.sha256 };

  /** The stored manifest, or null when there is none or it cannot be read. */
  async function storedManifest(): Promise<Manifest | null> {
    try {
      const stored = await storage.read(MANIFEST_KEY);
      return stored ? parseManifest(decodeText(stored)) : null;
    } catch {
      return null;
    }
  }

  /** The stored release, or null when a file is missing or does not check out. */
  async function readStored(manifest: Manifest): Promise<LoadedRelease | null> {
    try {
      const placesGz = await storage.read(placesKey(manifest));
      if (!placesGz) return null;
      const key = mergedKey(manifest);
      const mergedGz = key ? await storage.read(key) : null;
      return await readRelease(manifest, placesGz, mergedGz, readers);
    } catch {
      return null;
    }
  }

  /** Downloads, checks and reads a release, without storing it. */
  async function download(manifest: Manifest, signal?: AbortSignal) {
    const home = downloadsOf(manifest.places.url);
    if (!home) throw new ReleaseError("manifest", `${manifest.places.file} url is not https`);
    // Both urls are checked before either is fetched.
    const placesUrl = fileUrl(manifest.places, home);
    const mergedUrl = manifest.merged ? fileUrl(manifest.merged, home) : null;
    const placesGz = await get(placesUrl, signal);
    await verify(placesGz, manifest.places, readers.sha256);
    let mergedGz: Uint8Array | null = null;
    if (manifest.merged && mergedUrl) {
      mergedGz = await get(mergedUrl, signal);
      await verify(mergedGz, manifest.merged, readers.sha256);
    }
    const release = await readRelease(manifest, placesGz, mergedGz, readers, true);
    return { release, placesGz, mergedGz };
  }

  /** A release that is open but could not be stored, with its files, so a later check can store it without another download. */
  type Unstored = { manifest: Manifest; manifestBytes: Uint8Array; placesGz: Uint8Array; mergedGz: Uint8Array | null };
  let unstored: Unstored | null = null;

  const filesOf = (manifest: Manifest | null) => (manifest ? [placesKey(manifest), mergedKey(manifest)].filter((key) => key !== null) : []);

  /** The files a stored manifest names: none when it is not one this package reads, as then its release does not open. */
  function filesIn(manifest: Uint8Array): string[] {
    try {
      return filesOf(parseManifest(decodeText(manifest)));
    } catch {
      return [];
    }
  }

  /** The data files earlier stores wrote, in this run or another. */
  async function readWritten(): Promise<string[]> {
    try {
      const bytes = await storage.read(FILES_KEY);
      const value: unknown = bytes ? JSON.parse(decodeText(bytes)) : [];
      return Array.isArray(value) ? value.filter((key): key is string => typeof key === "string" && /^(places|merged)-[0-9a-f]{64}\.ndjson\.gz$/.test(key)) : [];
    } catch {
      return [];
    }
  }

  /** Removes the files not in `keep`, answering those that could not be removed. */
  async function removeFiles(keys: Iterable<string>, keep: readonly string[]): Promise<string[]> {
    const left: string[] = [];
    for (const key of new Set(keys)) {
      if (keep.includes(key)) continue;
      try {
        await storage.remove(key);
      } catch {
        left.push(key); // It takes space but does no harm; the next store tries again.
      }
    }
    return left;
  }

  /** Notes the data files there are, for a later store. */
  async function noteWritten(keys: readonly string[]) {
    try {
      await storage.write(FILES_KEY, encodeText(JSON.stringify([...new Set(keys)])));
    } catch {
      // At worst a file is left behind.
    }
  }

  /**
   * Stores a checked release: data files first, the manifest last, then the
   * old files go. Kept as `unstored` when that fails. Files are noted before
   * they are written, so a later store, in this run or another, removes those
   * of a release that was never stored or was replaced just before a stop.
   */
  async function store(release: Unstored) {
    const { manifest, manifestBytes, placesGz, mergedGz } = release;
    const before = unstored?.manifest ?? null;
    unstored = release;
    const wanted = filesOf(manifest);
    let written = [...(await readWritten()), ...filesOf(before)];
    // While the stored manifest cannot be read, nothing says which files are the last good copy's, so none go yet.
    let named: string[] = [];
    try {
      const stored = await storage.read(MANIFEST_KEY);
      named = stored ? filesIn(stored) : [];
      written = await removeFiles(written, [...wanted, ...named]);
    } catch {
      // Noted all the same, for a later store.
    }
    await noteWritten([...written, ...wanted, ...named]);
    await storage.write(placesKey(manifest), placesGz);
    const key = mergedKey(manifest);
    if (key && mergedGz) await storage.write(key, mergedGz);
    await storage.write(MANIFEST_KEY, manifestBytes);
    unstored = null;
    await noteWritten([...wanted, ...(await removeFiles([...written, ...named], wanted))]);
  }

  const failed = (reason: UpdateFailure, error: unknown): { reason: UpdateFailure; message: string } => ({ reason, message: message(error) });
  const reasonOf = (problem: ReleaseProblem): UpdateFailure => (problem === "format" ? "manifest" : problem);

  /**
   * Fetches the manifest and, when it names a release newer than `current`,
   * the release. Answers what happened, never throws. A release that checks
   * out but cannot be stored is still answered `updated`, with `storageError`.
   */
  async function fetchLatest(current: Manifest | null, signal?: AbortSignal): Promise<
    | { status: "up_to_date" }
    | { status: "older_release" }
    | { status: "format_unsupported"; message: string }
    | { status: "failed"; reason: UpdateFailure; message: string }
    | { status: "updated"; release: LoadedRelease; storageError?: string }
  > {
    let manifestBytes: Uint8Array;
    try {
      manifestBytes = await get(manifestUrl, signal);
    } catch (error) {
      return { status: "failed", ...failed("network", error) };
    }
    let full = false;
    try {
      const result = await afterManifest(manifestBytes, current, signal);
      // One that is open but not stored would be downloaded again by the next launch.
      full = unstored !== null;
      return result;
    } finally {
      // Written once the check has finished, so an app stopped half way
      // through a download checks again on its next open. Nor is one the app
      // stopped noted, so the next open checks again too.
      if (!signal?.aborted) await markChecked(storage, full);
    }
  }

  async function afterManifest(manifestBytes: Uint8Array, current: Manifest | null, signal?: AbortSignal): ReturnType<typeof fetchLatest> {
    let manifest: Manifest;
    try {
      manifest = parseManifest(decodeText(manifestBytes));
    } catch (error) {
      if (error instanceof ReleaseError && error.problem === "format") return { status: "format_unsupported", message: error.message };
      return { status: "failed", ...failed("manifest", error) };
    }
    if (current && manifest.data_version === current.data_version) {
      if (unstored) await store(unstored).catch(() => {}); // Still open; the next check tries again.
      return { status: "up_to_date" };
    }
    // An older release marked latest (a stale, replayed or re-pointed manifest) is never taken:
    // it would bring back what later releases changed or took out.
    if (current && isOlderRelease(manifest, current)) return { status: "older_release" };
    let downloaded: Awaited<ReturnType<typeof download>>;
    try {
      downloaded = await download(manifest, signal);
    } catch (error) {
      if (error instanceof ReleaseError) return { status: "failed", ...failed(reasonOf(error.problem), error) };
      return { status: "failed", ...failed("network", error) };
    }
    try {
      await store({ manifest, manifestBytes, placesGz: downloaded.placesGz, mergedGz: downloaded.mergedGz });
    } catch (error) {
      return { status: "updated", release: downloaded.release, storageError: message(error) };
    }
    return { status: "updated", release: downloaded.release };
  }

  const updatedResult = (dataVersion: string, storageError: string | undefined): UpdateResult =>
    storageError === undefined ? { status: "updated", dataVersion, stored: true } : { status: "updated", dataVersion, stored: false, message: storageError };

  // The newer of the stored and bundled copies, by their release time (see
  // `releaseTime`). Only that one is read; the other is read only if it fails.
  type Candidate = { manifest: Manifest; source: "storage" | "bundled"; read: () => Promise<LoadedRelease | null> };
  const candidates: Candidate[] = [];
  let bundleError: unknown = null;
  const storedM = await storedManifest();
  if (storedM) candidates.push({ manifest: storedM, source: "storage", read: () => readStored(storedM) });
  if (options.bundled) {
    try {
      const bundle = typeof options.bundled === "function" ? await options.bundled() : options.bundled;
      const bundleManifest = parseManifest(textOf(bundle.manifest));
      candidates.push({
        manifest: bundleManifest,
        source: "bundled",
        read: async () => {
          try {
            return await readRelease(bundleManifest, bundle.places, bundle.merged ?? null, readers);
          } catch (error) {
            bundleError = error;
            return null;
          }
        },
      });
    } catch (error) {
      bundleError = error;
    }
  }
  // The bundled copy goes first only when both times are read and it is the newer: a stored copy is
  // never passed over for a time that cannot be read.
  candidates.sort((a, b) => (isOlderRelease(a.manifest, b.manifest) ? 1 : isOlderRelease(b.manifest, a.manifest) ? -1 : a.source === "storage" ? -1 : 1));
  let open: Open | null = null;
  for (const candidate of candidates) {
    const release = await candidate.read();
    if (release) {
      open = index(release, candidate.source);
      break;
    }
  }

  let lastUpdate: UpdateResult | null = null;
  if (!open) {
    if (options.downloadWhenMissing === false) throw noCopy("there is no copy to open", bundleError, "copy");
    const result = await fetchLatest(null);
    if (result.status === "updated") {
      open = index(result.release, "download");
      lastUpdate = updatedResult(result.release.manifest.data_version, result.storageError);
    } else if (result.status === "format_unsupported") throw new OpenError("format_unsupported", result.message);
    else if (result.status === "failed") {
      const extra = bundleError ? ` (the bundled copy could not be read: ${message(bundleError)})` : "";
      throw new OpenError(result.reason, `no copy to open and the download failed: ${result.message}${extra}`);
    } else throw new OpenError("manifest", "no copy to open");
  }

  let current: Open = open;

  async function runUpdate(signal?: AbortSignal): Promise<UpdateResult> {
    const result = await fetchLatest(current.release.manifest, signal);
    if (result.status === "updated") current = index(result.release, "download");
    const dataVersion = current.release.manifest.data_version;
    if (result.status === "updated") lastUpdate = updatedResult(dataVersion, result.storageError);
    else if (result.status === "up_to_date") lastUpdate = { status: "up_to_date", dataVersion };
    else if (result.status === "older_release") lastUpdate = { status: "older_release", dataVersion };
    else if (result.status === "format_unsupported") lastUpdate = { status: "format_unsupported", dataVersion, message: result.message };
    else lastUpdate = { status: "failed", dataVersion, reason: result.reason, message: result.message };
    return lastUpdate;
  }

  const places: Places = {
    get info() {
      const m = current.release.manifest;
      const info: ReleaseInfo = { dataVersion: m.data_version, formatVersion: m.format_version, formatMinor: m.format_minor, source: current.source };
      if (m.release !== undefined) info.release = m.release;
      if (m.generated !== undefined) info.generated = m.generated;
      if (m.licence !== undefined) info.licence = m.licence;
      return info;
    },
    get dataVersion() {
      return current.release.manifest.data_version;
    },
    get attribution() {
      return current.release.manifest.attribution ?? ATTRIBUTION;
    },
    get lastUpdate() {
      return lastUpdate;
    },
    get size() {
      return current.release.places.length;
    },
    all() {
      return current.release.places;
    },
    resolveId(id) {
      if (current.byId.has(id)) return id;
      const into = current.release.redirects.get(id);
      return into !== undefined && current.byId.has(into) ? into : undefined;
    },
    get(id) {
      const resolved = places.resolveId(id);
      return resolved === undefined ? undefined : current.byId.get(resolved);
    },
    near(lat, lon, nearOptions = {}) {
      const { radiusKm, limit, kinds, groups } = nearArgs(lat, lon, nearOptions);
      const found: NearbyPlace[] = [];
      for (const place of current.grid.candidates(lat, lon, radiusKm)) {
        if (kinds && !kinds.has(place.kind)) continue;
        if (groups && !groups.has(place.group)) continue;
        const d = distanceKm(lat, lon, place.location.lat, place.location.lon);
        if (d <= radiusKm) found.push({ place, distanceKm: d });
      }
      return nearest(found, limit);
    },
    along(route, alongOptions = {}) {
      const { byId, grid } = current;
      const kinds = alongOptions.kinds ? new Set<string>(alongOptions.kinds) : null;
      const groups = alongOptions.groups ? new Set<string>(alongOptions.groups) : null;
      function* locate(centre: Point, radiusKm: number) {
        for (const place of grid.candidates(centre.lat, centre.lon, radiusKm)) {
          if ((!kinds || kinds.has(place.kind)) && (!groups || groups.has(place.group))) yield place;
        }
      }
      const { found, limit } = alongRoute(route, alongOptions, locate);
      return found.slice(0, limit).map(({ id, ...nearest }) => ({ place: byId.get(id)!, ...nearest }));
    },
    search(text, searchOptions = {}) {
      const limit = searchLimit(searchOptions);
      if (limit === 0) return [];
      const o = current;
      o.search ??= new SearchIndex(searchables(o.release.places));
      return o.search.search(text, searchOptions).slice(0, limit).map(({ id, ...rest }) => ({ place: o.byId.get(id)!, ...rest }));
    },
    displayName(place) {
      return displayNameOf(place);
    },
    update: shareUpdates(runUpdate, options.onUpdate),
  };

  // With a copy open, the check runs after openPlaces returns, so a slow or
  // missing network never holds up the app. Only with no copy at all does
  // opening wait for the download, above.
  if (open.source !== "download" && options.update !== false && (await isCheckDue(storage))) {
    places.update().catch(() => {
      // update() answers failures; this only keeps a surprise off the console.
    });
  }
  return places;
}
