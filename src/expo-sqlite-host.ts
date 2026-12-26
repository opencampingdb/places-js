import type { SqlValue, SqliteConnection, SqliteHost } from "./sqlite.js";
import { createExpoStorage, type ExpoDirectory, type ExpoFileSystem } from "./expo-storage.js";

/**
 * A gunzip that takes the file a piece at a time, as fflate's `Gunzip` class
 * does: built with a function that hears each decompressed piece, then given
 * the compressed pieces in order, the last with `final` true.
 */
export type StreamingGunzip = new (ondata: (data: Uint8Array, final: boolean) => void) => {
  push(chunk: Uint8Array, final?: boolean): void;
};

/** A file handle, as expo-file-system's `File.open()` gives one. */
interface ExpoFileHandle {
  readBytes(length: number): Promise<Uint8Array>;
  writeBytes(bytes: Uint8Array): Promise<void>;
  close(): void;
}

/** The parts of expo-file-system's `File` the SQLite host uses. */
interface ExpoFile {
  readonly uri: string;
  readonly exists: boolean;
  readonly size: number;
  create(options?: { intermediates?: boolean; overwrite?: boolean }): void;
  open(): ExpoFileHandle;
  digest(algorithm: "SHA-256"): Promise<string>;
  copy(destination: ExpoFile): Promise<void> | void;
  delete(): void;
}

/** The parts of expo-file-system's `Directory` the SQLite host uses. */
export interface ExpoSqliteDirectory extends ExpoDirectory {
  readonly uri: string;
  list(): Array<{ readonly name: string }>;
}

/** The parts of the expo-file-system module the SQLite host uses. */
export interface ExpoSqliteFileSystem {
  File: (new (...parts: Array<string | ExpoSqliteDirectory>) => ExpoFile) & {
    downloadFileAsync(url: string, destination: ExpoFile, options?: { idempotent?: boolean; signal?: AbortSignal }): Promise<unknown>;
  };
  Directory: new (...parts: Array<string | ExpoSqliteDirectory>) => ExpoSqliteDirectory;
  Paths: { readonly document: ExpoSqliteDirectory; readonly cache: ExpoSqliteDirectory };
}

/** The parts of an expo-sqlite connection the SQLite host uses. */
interface ExpoSqliteDatabase {
  getAllSync<T>(source: string, params: SqlValue[]): T[];
  getAllAsync<T>(source: string, params: SqlValue[]): Promise<T[]>;
  closeAsync(): Promise<void>;
  withExclusiveTransactionAsync(task: (txn: ExpoSqliteDatabase) => Promise<void>): Promise<void>;
  createSessionAsync(): Promise<{ applyChangesetAsync(changeset: Uint8Array): Promise<void>; closeAsync(): Promise<void> }>;
}

/** The parts of the expo-sqlite module the SQLite host uses. */
export interface ExpoSqliteModule {
  openDatabaseAsync(databaseName: string, options?: { useNewConnection?: boolean }, directory?: string): Promise<ExpoSqliteDatabase>;
}

/** The parts of expo-asset the SQLite host uses. */
export interface ExpoAssetModule {
  Asset: { fromModule(module: number): { downloadAsync(): Promise<{ localUri: string | null }> } };
}

export interface ExpoSqliteOptions {
  /**
   * Undoes gzip a piece at a time, so a whole database is never held in
   * memory: pass `Gunzip` from fflate. Expo has no native gunzip, so this
   * runs in JavaScript, in short steps between file reads, without holding
   * up the app for more than a moment at a time.
   */
  gunzip: StreamingGunzip;
  /**
   * The database shipped inside the app, so the first launch works with no
   * network: the release's `manifest.json` and its `ocdb.sqlite.gz`
   * unpacked, as an asset (`require("./assets/ocdb.db")`). It is copied
   * into the folder when it is newer than the copy there.
   */
  bundled?: { manifest: string | Uint8Array | object; database: number } | undefined;
  /**
   * The directory to keep the folder in. Defaults to `Paths.document` from
   * expo-file-system, which the system never clears.
   */
  directory?: ExpoSqliteDirectory | undefined;
  /** The folder's name inside the directory. Defaults to `opencampingdb-sqlite`. */
  folder?: string | undefined;
}

/** How many compressed bytes each step of a gunzip reads: small enough that one step takes milliseconds. */
const GUNZIP_CHUNK = 256 * 1024;

/** A file:// uri as the plain path expo-sqlite takes for a directory. */
const pathOf = (uri: string) => decodeURIComponent(uri.replace(/^file:\/\//, ""));

export function createExpoSqliteHost(fs: ExpoSqliteFileSystem, sqlite: ExpoSqliteModule, asset: ExpoAssetModule | null, options: ExpoSqliteOptions): SqliteHost {
  if (typeof options.gunzip !== "function") throw new TypeError("expoSqliteDatabase: pass a gunzip, such as Gunzip from fflate");
  const folder = options.folder ?? "opencampingdb-sqlite";
  const storage = createExpoStorage(fs as unknown as ExpoFileSystem, { directory: options.directory, folder });
  const directory = () => {
    const dir = new fs.Directory(options.directory ?? fs.Paths.document, folder);
    if (!dir.exists) dir.create({ intermediates: true, idempotent: true });
    return dir;
  };
  const file = (name: string) => {
    if (!/^[A-Za-z0-9_-][A-Za-z0-9._-]*$/.test(name)) throw new TypeError(`expoSqliteDatabase: ${name} is not a plain file name`);
    return new fs.File(directory(), name);
  };
  const fresh = (name: string) => {
    const f = file(name);
    if (f.exists) f.delete();
    f.create();
    return f;
  };
  const connect = (name: string) => sqlite.openDatabaseAsync(name, { useNewConnection: true }, pathOf(directory().uri));

  const host: SqliteHost = {
    read: (key) => storage.read(key),
    write: (key, bytes) => storage.write(key, bytes),
    async remove(key) {
      await storage.remove(key);
      for (const journal of [`${key}-journal`, `${key}-wal`, `${key}-shm`]) {
        const f = file(journal);
        if (f.exists) f.delete();
      }
    },
    async open(name) {
      if (!file(name).exists) throw new Error(`${name} is missing`);
      const db = await connect(name);
      const conn: SqliteConnection = {
        all: (sql, params = []) => db.getAllSync<Record<string, unknown>>(sql, [...params]),
        close: () => db.closeAsync(),
      };
      return conn;
    },
    async applyChangesets(name, changesets) {
      // A connection of its own, closed afterwards; the exclusive transaction opens and closes another.
      const db = await connect(name);
      try {
        await db.withExclusiveTransactionAsync(async (txn) => {
          const session = await txn.createSessionAsync();
          try {
            for (const changeset of changesets) await session.applyChangesetAsync(changeset);
          } finally {
            await session.closeAsync();
          }
        });
      } finally {
        await db.closeAsync();
      }
    },
    async quickCheck(name) {
      const db = await connect(name);
      try {
        const [row] = await db.getAllAsync<Record<string, unknown>>("PRAGMA quick_check(1)", []);
        return row?.quick_check;
      } finally {
        await db.closeAsync();
      }
    },
    async download(url, name, signal) {
      const target = file(name);
      if (target.exists) target.delete();
      await fs.File.downloadFileAsync(url, target, signal ? { idempotent: true, signal } : { idempotent: true });
    },
    async copy(from, to) {
      const target = file(to);
      if (target.exists) target.delete();
      await file(from).copy(target);
    },
    async check(name) {
      const f = file(name);
      return { bytes: f.size, sha256: await f.digest("SHA-256") };
    },
    async gunzip(from, to, limit) {
      const input = file(from).open();
      const output = fresh(to).open();
      try {
        const pieces: Uint8Array[] = [];
        let left = limit;
        const gunzip = new options.gunzip((data) => {
          left -= data.length;
          if (left < 0) throw new Error(`it unpacks to more than ${limit} bytes`);
          pieces.push(data);
        });
        for (;;) {
          // Each read waits on the native side, so the app runs between steps.
          const chunk = await input.readBytes(GUNZIP_CHUNK);
          const final = chunk.length < GUNZIP_CHUNK;
          gunzip.push(chunk, final);
          for (const piece of pieces.splice(0)) await output.writeBytes(piece);
          if (final) break;
        }
      } finally {
        input.close();
        output.close();
      }
    },
    async list() {
      return directory()
        .list()
        .map((entry) => entry.name);
    },
  };
  if (options.bundled) {
    const { manifest, database } = options.bundled;
    host.bundled = {
      manifest,
      async copyTo(name) {
        if (!asset) throw new Error("expo-asset is needed for a bundled database");
        const { localUri } = await asset.Asset.fromModule(database).downloadAsync();
        if (!localUri) throw new Error("the bundled database has no local file");
        const source = new fs.File(localUri);
        const target = file(name);
        if (target.exists) target.delete();
        await source.copy(target);
        // On Android the asset was unpacked into the cache first: that copy is no longer needed.
        if (localUri.startsWith(fs.Paths.cache.uri)) {
          try {
            source.delete();
          } catch {
            // The system clears the cache in time.
          }
        }
      },
    };
  }
  return host;
}
