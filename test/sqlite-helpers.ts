import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import type { FetchLike, SqliteHost, SqlValue } from "../src/index.js";
import { nodeFileStorage } from "../src/node.js";
import { MANIFEST_URL, fixtureMerged, fixturePlaces, makeRelease, type ReleaseEdits, type fakeServer } from "./helpers.js";

/** The parts of node:sqlite the tests use. It is in Node 22.5 and later; on Node 20 the SQLite tests are skipped. */
interface Statement {
  all(...params: unknown[]): Record<string, unknown>[];
  run(...params: unknown[]): unknown;
}
interface Database {
  exec(sql: string): void;
  prepare(sql: string): Statement;
  close(): void;
  createSession(options?: { table?: string; db?: string }): { changeset(): Uint8Array; close(): void };
  applyChangeset(changeset: Uint8Array, options?: unknown): boolean;
  enableDefensive?(on: boolean): void;
}
interface NodeSqlite {
  DatabaseSync: new (path: string, options?: { readOnly?: boolean }) => Database;
}

const getBuiltin = (process as unknown as { getBuiltinModule?: (id: string) => unknown }).getBuiltinModule;
let loaded: NodeSqlite | null = null;
try {
  loaded = (getBuiltin?.("node:sqlite") as NodeSqlite | undefined) ?? null;
} catch {
  loaded = null;
}
/** node:sqlite, or null where this Node has none. */
export const sqlite = loaded;

const temporaryFolders: string[] = [];
export function temporaryFolder(): string {
  const path = mkdtempSync(join(tmpdir(), "places-sqlite-"));
  temporaryFolders.push(path);
  return path;
}
export function removeTemporaryFolders() {
  for (const path of temporaryFolders.splice(0)) rmSync(path, { recursive: true, force: true });
}

function open(path: string): Database {
  const db = new sqlite!.DatabaseSync(path);
  db.enableDefensive?.(false);
  return db;
}

// The tables of the data repository's pipeline/database.py that this package reads, at layout 3 and 4.
const SCHEMA = `
CREATE TABLE release (
    id INTEGER PRIMARY KEY CHECK (id = 1), data_version TEXT NOT NULL, release TEXT NOT NULL, generated TEXT NOT NULL,
    format_version INTEGER NOT NULL, format_minor INTEGER NOT NULL, layout_version INTEGER NOT NULL, licence TEXT NOT NULL, attribution TEXT NOT NULL
);
CREATE TABLE places (
    id TEXT PRIMARY KEY NOT NULL, name TEXT, kind TEXT NOT NULL, "group" TEXT NOT NULL, lat REAL NOT NULL, lon REAL NOT NULL,
    status TEXT NOT NULL, state TEXT, standing TEXT, rating_count INTEGER, rating_mean REAL, updated TEXT NOT NULL, record TEXT NOT NULL
);
CREATE TABLE merged (id TEXT PRIMARY KEY NOT NULL, merged_into TEXT NOT NULL);
`;
const INDEXES = `
CREATE INDEX places_kind ON places (kind);
CREATE INDEX places_group ON places ("group");
CREATE INDEX places_lat_lon ON places (lat, lon);
`;
const LAYOUT_4 = `
CREATE TABLE places_cells (cell INTEGER NOT NULL, place TEXT NOT NULL, PRIMARY KEY (cell, place)) WITHOUT ROWID;
CREATE VIRTUAL TABLE places_search USING fts5(id UNINDEXED, name, label, town, description, tokenize = 'unicode61 remove_diacritics 2');
INSERT INTO places_cells SELECT CAST((lat + 90) * 10 AS INTEGER) * 3600 + CAST((lon + 180) * 10 AS INTEGER), id FROM places ORDER BY 1, 2;
INSERT INTO places_search (rowid, id, name, label, town, description)
  SELECT rowid, id, name, json_extract(record, '$.label.text'), json_extract(record, '$.facts.locality.name'), json_extract(record, '$.description') FROM places ORDER BY id;
`;
const TABLES: Record<number, string[]> = {
  3: ["release", "places", "merged"],
  4: ["release", "places", "merged", "places_cells", "places_search_data", "places_search_idx", "places_search_content", "places_search_docsize", "places_search_config"],
};

/** Writes a release as an SQLite database the way the data repository builds one. */
export function buildDatabase(path: string, manifest: Record<string, any>, places: Record<string, unknown>[], merged: Record<string, unknown>[], layout: number) {
  const db = open(path);
  try {
    db.exec("PRAGMA page_size = 4096; PRAGMA journal_mode = DELETE");
    db.exec(SCHEMA);
    db.prepare("INSERT INTO release VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?)").run(
      manifest.data_version,
      manifest.release,
      manifest.generated,
      manifest.format_version,
      manifest.format_minor,
      layout,
      manifest.licence,
      manifest.attribution,
    );
    const insert = db.prepare("INSERT INTO places VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, ?, ?)");
    for (const p of [...places].sort((a, b) => ((a.id as string) < (b.id as string) ? -1 : 1))) {
      const location = p.location as { lat: number; lon: number };
      insert.run(p.id, (p.name as string | null) ?? null, p.kind, p.group, location.lat, location.lon, p.status ?? "open", p.updated ?? "2026-11-01T00:00:00Z", JSON.stringify(p));
    }
    const insertMerged = db.prepare("INSERT INTO merged VALUES (?, ?)");
    for (const m of merged) insertMerged.run(m.id, m.merged_into);
    db.exec(INDEXES);
    if (layout >= 4) db.exec(LAYOUT_4);
    db.exec(`PRAGMA user_version = ${layout}`);
  } finally {
    db.close();
  }
}

/** The changeset that turns the database at `oldPath` into the one at `newPath`, recorded by a session. */
export function makeChangeset(oldPath: string, newPath: string, layout: number): Uint8Array {
  const work = join(temporaryFolder(), "changeset.sqlite");
  copyFileSync(oldPath, work);
  const db = open(work);
  try {
    db.exec(`ATTACH DATABASE '${newPath.replace(/'/g, "''")}' AS n`);
    const session = db.createSession({ db: "main" });
    for (const table of TABLES[layout]!) {
      const columns = db.prepare(`SELECT name FROM pragma_table_info('${table}')`).all().map((row) => `"${row.name as string}"`);
      const same = columns.map((c) => `x.${c} IS main."${table}".${c}`).join(" AND ");
      db.exec(`DELETE FROM main."${table}" WHERE NOT EXISTS (SELECT 1 FROM n."${table}" x WHERE ${same})`);
      db.exec(`INSERT INTO main."${table}" SELECT * FROM n."${table}" EXCEPT SELECT * FROM main."${table}"`);
    }
    const changeset = session.changeset();
    session.close();
    return changeset;
  } finally {
    db.close();
  }
}

const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

export interface SqliteRelease {
  n: number;
  layout: number;
  dataVersion: string;
  manifest: Record<string, any>;
  manifestBytes: Uint8Array;
  /** The unpacked database, for bundling and for making changesets from. */
  databasePath: string;
  databaseUrl: string;
  /** Every file the release publishes, by url. */
  files: Map<string, Uint8Array>;
  changesetUrls: string[];
}

export interface SqliteReleaseEdits extends ReleaseEdits {
  /** The database layout. Defaults to 3. */
  layout?: number;
  /** Earlier releases to make changesets from, each `day: false` unless listed in `daily`. */
  from?: SqliteRelease[];
  daily?: SqliteRelease[];
  /** Changeset entries to carry from the release before, as the data repository does. */
  carry?: SqliteRelease;
}

/** A release with its SQLite database and changesets, made from the fixture release with some edits. */
export function makeSqliteRelease(edits: SqliteReleaseEdits = {}): SqliteRelease {
  const layout = edits.layout ?? 3;
  const { edit, ...rest } = edits;
  const base = makeRelease(rest);
  const manifest = base.manifest as Record<string, any>;
  const n = edits.n ?? 1;
  const tag = manifest.release as string;
  const databasePath = join(temporaryFolder(), "ocdb.sqlite");
  buildDatabase(databasePath, manifest, edits.places ?? fixturePlaces(), edits.merged ?? fixtureMerged(), layout);
  const unpacked = readFileSync(databasePath);
  const packed = new Uint8Array(gzipSync(unpacked));
  const databaseUrl = `https://example.org/releases/${tag}/ocdb.sqlite.gz`;
  const files = new Map<string, Uint8Array>([
    [base.placesUrl, base.placesGz],
    [base.mergedUrl, base.mergedGz],
    [databaseUrl, packed],
  ]);
  manifest.layout_version = layout;
  manifest.database = { file: "ocdb.sqlite.gz", url: databaseUrl, sha256: sha(packed), bytes: packed.length, unpacked_bytes: unpacked.length };
  const changesets: Record<string, unknown>[] = [...((edits.carry?.manifest.changesets as Record<string, unknown>[] | undefined) ?? [])];
  const changesetUrls: string[] = [];
  for (const [list, day] of [
    [edits.from ?? [], false],
    [edits.daily ?? [], true],
  ] as const) {
    for (const previous of list) {
      const raw = makeChangeset(previous.databasePath, databasePath, layout);
      const gz = new Uint8Array(gzipSync(raw));
      const file = day ? `changeset-day-${previous.dataVersion}.bin.gz` : `changeset-${previous.dataVersion}.bin.gz`;
      const url = `https://example.org/releases/${tag}/${file}`;
      files.set(url, gz);
      changesetUrls.push(url);
      changesets.push({ file, url, sha256: sha(gz), bytes: gz.length, unpacked_bytes: raw.length, from: previous.dataVersion, to: manifest.data_version, day });
    }
  }
  manifest.changesets = changesets;
  edit?.(manifest);
  const manifestBytes = new TextEncoder().encode(JSON.stringify(manifest));
  return { n, layout, dataVersion: manifest.data_version, manifest, manifestBytes, databasePath, databaseUrl, files, changesetUrls };
}

export interface HostLog {
  applied: number[];
  downloads: string[];
}

/**
 * A SqliteHost over node:sqlite and a folder on disk, standing in for the
 * Expo one in tests. Downloads go through the given fetch, so the fake
 * server serves them.
 */
export function nodeSqliteHost(folder: string, fetch: FetchLike, options: { bundled?: SqliteRelease; failApply?: boolean; failPointer?: boolean; failOpen?: (file: string) => boolean } = {}): SqliteHost & { log: HostLog } {
  const files = nodeFileStorage(folder);
  const log: HostLog = { applied: [], downloads: [] };
  const path = (file: string) => {
    if (!/^[A-Za-z0-9._-]+$/.test(file)) throw new TypeError(`${file} is not a plain file name`);
    return join(folder, file);
  };
  const host: SqliteHost & { log: HostLog } = {
    log,
    read: (key) => files.read(key),
    write: async (key, bytes) => {
      if (options.failPointer && key === "database.json") throw new Error("disk full");
      await files.write(key, bytes);
    },
    remove: (key) => files.remove(key),
    async open(file) {
      if (!existsSync(path(file))) throw new Error(`${file} is missing`);
      if (options.failOpen?.(file)) throw new Error("database is locked");
      const db = new sqlite!.DatabaseSync(path(file), { readOnly: true });
      return {
        all: (sql: string, params: readonly SqlValue[] = []) => db.prepare(sql).all(...params),
        close: async () => db.close(),
      };
    },
    async applyChangesets(file, changesets) {
      if (options.failApply) throw new Error("the apply failed");
      const db = open(path(file));
      try {
        db.exec("BEGIN IMMEDIATE");
        try {
          for (const changeset of changesets) {
            if (!db.applyChangeset(changeset)) throw new Error("the changeset met a conflict");
          }
          db.exec("COMMIT");
        } catch (error) {
          db.exec("ROLLBACK");
          throw error;
        }
      } finally {
        db.close();
      }
      log.applied.push(changesets.length);
    },
    async copy(from, to) {
      copyFileSync(path(from), path(to));
    },
    async download(url, file) {
      log.downloads.push(url);
      const res = await fetch(url, { method: "GET", headers: {} });
      if (res.status < 200 || res.status > 299) throw new Error(`${url}: HTTP ${res.status}`);
      await writeFile(path(file), new Uint8Array(await res.arrayBuffer()));
    },
    async check(file) {
      const bytes = await readFile(path(file));
      return { bytes: bytes.length, sha256: sha(bytes) };
    },
    async gunzip(from, to) {
      writeFileSync(path(to), gunzipSync(readFileSync(path(from))));
    },
    list: () => readdir(folder).catch(() => []),
  };
  if (options.bundled) {
    const bundled = options.bundled;
    host.bundled = { manifest: bundled.manifestBytes, copyTo: async (file) => copyFileSync(bundled.databasePath, path(file)) };
  }
  return host;
}

/** The size of a file, for checks on what the host keeps. */
export const sizeOf = (path: string) => statSync(path).size;

/** Publishes a release on the fake server: its manifest at MANIFEST_URL and every file at its url. */
export function publish(server: ReturnType<typeof fakeServer>, release: SqliteRelease): SqliteRelease {
  for (const [url, bytes] of release.files) server.serve(url, bytes);
  server.serve(MANIFEST_URL, release.manifestBytes);
  return release;
}
