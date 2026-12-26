import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import type { FetchLike } from "../src/index.js";

// Tests run from .test-build/test, so the fixture is two folders up.
const fixture = new URL("../../test/fixtures/release/", import.meta.url);
const readFixture = (name: string) => readFileSync(new URL(name, fixture), "utf8");
const ndjson = (text: string) =>
  text
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as Record<string, unknown>);

export const MANIFEST_URL = "https://example.org/releases/latest/download/manifest.json";

/** The fixture release's places, as plain objects. */
export const fixturePlaces = (): Record<string, unknown>[] => ndjson(readFixture("places.ndjson"));
export const fixtureMerged = (): Record<string, unknown>[] => ndjson(readFixture("merged.ndjson"));

/** Ids in the fixture, by what the tests use them for. */
export const ID = {
  namedCamp: "ocdb_01J00000000000000000000001",
  labelled: "ocdb_01J00000000000000000000002",
  toilet: "ocdb_01J00000000000000000000003",
  dumpPoint: "ocdb_01J00000000000000000000004",
  caravanPark: "ocdb_01J00000000000000000000005",
  kept: "ocdb_01J00000000000000000000006",
  unknownKind: "ocdb_01J00000000000000000000007",
  farAway: "ocdb_01J00000000000000000000008",
  merged: "ocdb_01J00000000000000000000099",
  removed: "ocdb_01J00000000000000000000077",
} as const;

export interface Release {
  manifest: Record<string, unknown>;
  manifestBytes: Uint8Array;
  placesGz: Uint8Array;
  mergedGz: Uint8Array;
  placesUrl: string;
  mergedUrl: string;
}

export interface ReleaseEdits {
  /** A number n gives data_version 202612<dd>T000000Z-000000n, so tests read as "release 2". */
  n?: number;
  formatVersion?: number;
  formatMinor?: number;
  /** A data_version and generated time other than release n's, written into the files as well as the manifest. */
  dataVersion?: string;
  generated?: string;
  places?: Record<string, unknown>[];
  merged?: Record<string, unknown>[];
  /** Change the manifest after the files are described in it. */
  edit?: (manifest: Record<string, unknown>) => void;
}

export const dataVersion = (n: number) => `202612${String(n).padStart(2, "0")}T000000Z-${String(n).padStart(7, "0")}`;

const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const gz = (records: Record<string, unknown>[]) => new Uint8Array(gzipSync(Buffer.from(records.map((r) => JSON.stringify(r)).join("\n") + "\n")));

/** The fixture release, or a release made from it with some edits, with each file's size and SHA-256 in the manifest. */
export function makeRelease(edits: ReleaseEdits = {}): Release {
  const n = edits.n ?? 1;
  const tag = `data-202612${String(n).padStart(2, "0")}T000000Z`;
  const manifest = JSON.parse(readFixture("manifest.json")) as Record<string, any>;
  const placesGz = gz(edits.places ?? fixturePlaces());
  const mergedGz = gz(edits.merged ?? fixtureMerged());
  const placesUrl = `https://example.org/releases/${tag}/places.ndjson.gz`;
  const mergedUrl = `https://example.org/releases/${tag}/merged.ndjson.gz`;
  manifest.data_version = dataVersion(n);
  manifest.release = tag;
  manifest.generated = `2026-12-${String(n).padStart(2, "0")}T00:00:00Z`;
  if (edits.dataVersion !== undefined) manifest.data_version = edits.dataVersion;
  if (edits.generated !== undefined) manifest.generated = edits.generated;
  if (edits.formatVersion !== undefined) manifest.format_version = edits.formatVersion;
  if (edits.formatMinor !== undefined) manifest.format_minor = edits.formatMinor;
  Object.assign(manifest.places, { url: placesUrl, sha256: sha(placesGz), bytes: placesGz.length });
  Object.assign(manifest.merged, { url: mergedUrl, sha256: sha(mergedGz), bytes: mergedGz.length });
  edits.edit?.(manifest);
  const manifestBytes = new TextEncoder().encode(JSON.stringify(manifest));
  return { manifest, manifestBytes, placesGz, mergedGz, placesUrl, mergedUrl };
}

/**
 * A fake GitHub: serves the published release's manifest at MANIFEST_URL and
 * every file ever published at its url, and records each request.
 */
export function fakeServer() {
  const files = new Map<string, Uint8Array>();
  const requests: string[] = [];
  let offline = false;
  const broken = new Set<string>();
  const server = {
    requests,
    publish(release: Release) {
      files.set(MANIFEST_URL, release.manifestBytes);
      files.set(release.placesUrl, release.placesGz);
      files.set(release.mergedUrl, release.mergedGz);
      return release;
    },
    /** Serves bytes at a url, the manifest's own included. */
    serve(url: string, bytes: Uint8Array) {
      files.set(url, bytes);
    },
    /** Every request fails as if there were no network. */
    setOffline(value: boolean) {
      offline = value;
    },
    /** The url answers with one byte changed, as a damaged download would. */
    damage(url: string) {
      broken.add(url);
    },
    /** The url answers as published again. */
    repair(url: string) {
      broken.delete(url);
    },
    fetch: (async (url) => {
      requests.push(url);
      if (offline) throw new TypeError("Network request failed");
      const body = files.get(url);
      if (!body) return { status: 404, arrayBuffer: async () => new ArrayBuffer(0) };
      const copy = body.slice();
      if (broken.has(url)) copy[copy.length - 1] = copy[copy.length - 1]! ^ 0xff;
      return { status: 200, arrayBuffer: async () => copy.buffer };
    }) as FetchLike,
  };
  return server;
}

/** Runs `check` until it passes, for up to a second. */
export async function waitFor(check: () => void): Promise<void> {
  for (const end = Date.now() + 1000; ; await new Promise((done) => setTimeout(done, 10))) {
    try {
      return check();
    } catch (error) {
      if (Date.now() > end) throw error;
    }
  }
}
