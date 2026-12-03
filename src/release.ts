import { sha256Hex, type Sha256 } from "./sha256.js";
import type { Place } from "./generated.js";

/** The newest `format_version` this package reads. Releases of this format or lower are read, whatever their `format_minor`. */
export const SUPPORTED_FORMAT_VERSION = 13;

/** Undoes gzip. */
export type Gunzip = (bytes: Uint8Array) => Promise<Uint8Array> | Uint8Array;

/** One file in the manifest. */
export interface ManifestFile {
  file: string;
  url: string;
  sha256: string;
  bytes: number;
  count?: number;
}

/**
 * The parts of a release manifest this package reads. Any other field is
 * kept in `raw`, untouched.
 */
export interface Manifest {
  format_version: number;
  format_minor: number;
  data_version: string;
  release?: string;
  generated?: string;
  licence?: string;
  attribution?: string;
  places: ManifestFile;
  merged?: ManifestFile;
  /** The whole manifest as it came, unknown fields included. */
  raw: Record<string, unknown>;
}

/** Why a release could not be read. */
export type ReleaseProblem = "manifest" | "format" | "checksum" | "gunzip" | "parse";

export class ReleaseError extends Error {
  constructor(
    readonly problem: ReleaseProblem,
    message: string,
  ) {
    super(message);
    this.name = "ReleaseError";
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

function fileEntry(value: unknown, name: string): ManifestFile {
  if (
    !isRecord(value) ||
    typeof value.file !== "string" ||
    typeof value.url !== "string" ||
    typeof value.sha256 !== "string" ||
    !/^[0-9a-f]{64}$/.test(value.sha256) ||
    !Number.isSafeInteger(value.bytes) ||
    (value.bytes as number) < 0
  ) {
    throw new ReleaseError("manifest", `manifest entry ${name} is missing or not a file`);
  }
  const entry: ManifestFile = { file: value.file, url: value.url, sha256: value.sha256, bytes: value.bytes as number };
  if (Number.isSafeInteger(value.count)) entry.count = value.count as number;
  return entry;
}

/** Reads a manifest, refusing one this package cannot read. Unknown fields and entries are ignored. */
export function parseManifest(value: unknown): Manifest {
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      throw new ReleaseError("manifest", "manifest is not JSON");
    }
  }
  if (!isRecord(value)) throw new ReleaseError("manifest", "manifest is not an object");
  const { format_version, format_minor, data_version } = value;
  if (!Number.isSafeInteger(format_version) || (format_version as number) < 1) throw new ReleaseError("manifest", "manifest has no format_version");
  if ((format_version as number) > SUPPORTED_FORMAT_VERSION) {
    throw new ReleaseError("format", `format_version ${String(format_version)} is newer than ${SUPPORTED_FORMAT_VERSION}, the newest this package reads`);
  }
  if (typeof data_version !== "string" || data_version.length === 0) throw new ReleaseError("manifest", "manifest has no data_version");
  const manifest: Manifest = {
    format_version: format_version as number,
    format_minor: Number.isSafeInteger(format_minor) ? (format_minor as number) : 0,
    data_version,
    places: fileEntry(value.places, "places"),
    raw: value,
  };
  if (value.merged !== undefined) manifest.merged = fileEntry(value.merged, "merged");
  for (const field of ["release", "generated", "licence", "attribution"] as const) {
    const v = value[field];
    if (typeof v === "string") manifest[field] = v;
  }
  return manifest;
}

/** Throws unless `bytes` has the manifest's length and SHA-256. */
export async function verify(bytes: Uint8Array, entry: ManifestFile, digest?: Sha256): Promise<void> {
  if (bytes.length !== entry.bytes) {
    throw new ReleaseError("checksum", `${entry.file} is ${bytes.length} bytes, the manifest says ${entry.bytes}`);
  }
  let sum: string;
  try {
    sum = await sha256Hex(bytes, digest);
  } catch (error) {
    throw new ReleaseError("checksum", `${entry.file} could not be checked: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (sum !== entry.sha256) throw new ReleaseError("checksum", `${entry.file} has SHA-256 ${sum}, the manifest says ${entry.sha256}`);
}

/** The gunzip this runtime has, or undefined when it has none (React Native). */
export function builtInGunzip(): Gunzip | undefined {
  if (typeof (globalThis as { DecompressionStream?: unknown }).DecompressionStream !== "function") return undefined;
  return async (bytes) => {
    const stream = new Blob([bytes as Uint8Array<ArrayBuffer>]).stream().pipeThrough(new DecompressionStream("gzip") as unknown as TransformStream<Uint8Array, Uint8Array>);
    return new Uint8Array(await new Response(stream).arrayBuffer());
  };
}

export async function gunzipWith(gunzip: Gunzip, bytes: Uint8Array, file: string): Promise<Uint8Array> {
  try {
    return await gunzip(bytes);
  } catch (error) {
    throw new ReleaseError("gunzip", `${file} did not decompress: ${error instanceof Error ? error.message : String(error)}`);
  }
}

type Decode = (bytes: Uint8Array) => string;

/** UTF-8 bytes as text, with or without a TextDecoder in the runtime. */
export function decodeText(bytes: Uint8Array): string {
  return utf8Decoder()(bytes);
}

/** Text as UTF-8 bytes. TextEncoder is in every runtime the package supports. */
export function encodeText(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

/** TextDecoder where there is one, else a plain UTF-8 decoder. */
function utf8Decoder(): Decode {
  if (typeof TextDecoder === "function") {
    const decoder = new TextDecoder("utf-8", { fatal: true });
    return (bytes) => decoder.decode(bytes);
  }
  return decodeUtf8;
}

function decodeUtf8(bytes: Uint8Array): string {
  let out = "";
  const codes: number[] = [];
  for (let i = 0; i < bytes.length; ) {
    const b = bytes[i]!;
    let code: number;
    let extra: number;
    if (b < 0x80) {
      code = b;
      extra = 0;
    } else if (b >= 0xc2 && b < 0xe0) {
      code = b & 0x1f;
      extra = 1;
    } else if (b >= 0xe0 && b < 0xf0) {
      code = b & 0x0f;
      extra = 2;
    } else if (b >= 0xf0 && b < 0xf5) {
      code = b & 0x07;
      extra = 3;
    } else {
      throw new TypeError("not UTF-8");
    }
    for (let j = 1; j <= extra; j++) {
      const next = bytes[i + j];
      if (next === undefined || (next & 0xc0) !== 0x80) throw new TypeError("not UTF-8");
      code = (code << 6) | (next & 0x3f);
    }
    i += extra + 1;
    codes.push(code);
    if (codes.length >= 4096) {
      out += String.fromCodePoint(...codes);
      codes.length = 0;
    }
  }
  return out + String.fromCodePoint(...codes);
}

/**
 * The JSON objects of an NDJSON file, one per line. Each line is decoded on
 * its own, so the whole file is never held as one string.
 */
export function parseNdjson(bytes: Uint8Array, file: string): Record<string, unknown>[] {
  const decode = utf8Decoder();
  const out: Record<string, unknown>[] = [];
  let start = 0;
  let line = 0;
  while (start < bytes.length) {
    let end = bytes.indexOf(0x0a, start);
    if (end === -1) end = bytes.length;
    line++;
    if (end > start) {
      let value: unknown;
      try {
        const text = decode(bytes.subarray(start, end));
        value = text.trim() === "" ? undefined : JSON.parse(text);
      } catch {
        throw new ReleaseError("parse", `${file} line ${line} is not JSON`);
      }
      if (value !== undefined) {
        if (!isRecord(value)) throw new ReleaseError("parse", `${file} line ${line} is not an object`);
        out.push(value);
      }
    }
    start = end + 1;
  }
  return out;
}

/** A release read into memory. */
export interface LoadedRelease {
  manifest: Manifest;
  places: Place[];
  /** Merged id to the id it was merged into. */
  redirects: Map<string, string>;
}

/** How a release's files are undone and checked. */
export interface Readers {
  gunzip: Gunzip;
  sha256?: Sha256 | undefined;
}

/** Checks (unless `checked` says that is done), decompresses and reads a release's files. */
export async function readRelease(manifest: Manifest, placesGz: Uint8Array, mergedGz: Uint8Array | null, readers: Readers, checked = false): Promise<LoadedRelease> {
  const { gunzip } = readers;
  if (manifest.merged && !mergedGz) throw new ReleaseError("checksum", `${manifest.merged.file} is missing`);
  if (!checked) {
    await verify(placesGz, manifest.places, readers.sha256);
    if (manifest.merged && mergedGz) await verify(mergedGz, manifest.merged, readers.sha256);
  }
  const records = parseNdjson(await gunzipWith(gunzip, placesGz, manifest.places.file), manifest.places.file);
  const places: Place[] = [];
  for (const record of records) {
    const location = record.location;
    if (
      typeof record.id !== "string" ||
      typeof record.kind !== "string" ||
      !isRecord(location) ||
      typeof location.lat !== "number" ||
      typeof location.lon !== "number" ||
      !Number.isFinite(location.lat) ||
      !Number.isFinite(location.lon)
    ) {
      throw new ReleaseError("parse", `${manifest.places.file} has a record without an id, kind or location`);
    }
    places.push(record as unknown as Place);
  }
  const redirects = new Map<string, string>();
  if (manifest.merged && mergedGz) {
    for (const line of parseNdjson(await gunzipWith(gunzip, mergedGz, manifest.merged.file), manifest.merged.file)) {
      if (typeof line.id === "string" && typeof line.merged_into === "string") redirects.set(line.id, line.merged_into);
    }
  }
  return { manifest, places, redirects };
}
