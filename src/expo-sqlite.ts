import { Asset } from "expo-asset";
import * as FileSystem from "expo-file-system";
import * as SQLite from "expo-sqlite";
import { createExpoSqliteHost, type ExpoAssetModule, type ExpoSqliteFileSystem, type ExpoSqliteModule, type ExpoSqliteOptions } from "./expo-sqlite-host.js";
import type { SqliteHost } from "./sqlite.js";

export type { ExpoSqliteDirectory, ExpoSqliteOptions, StreamingGunzip } from "./expo-sqlite-host.js";

/**
 * The SQLite backend for iOS and Android, through expo-sqlite,
 * expo-file-system and expo-asset (Expo SDK 58 or later). Pass it to
 * `openPlaces` as `sqlite`. The release's database is kept in a folder in the
 * app's document directory and opened at once; downloads, checksums and
 * changesets run natively, and only gunzip runs in JavaScript, a piece at a
 * time.
 */
export function expoSqliteDatabase(options: ExpoSqliteOptions): SqliteHost {
  return createExpoSqliteHost(FileSystem as unknown as ExpoSqliteFileSystem, SQLite as unknown as ExpoSqliteModule, { Asset } as unknown as ExpoAssetModule, options);
}
