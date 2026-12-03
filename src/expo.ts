import * as FileSystem from "expo-file-system";
import { createExpoStorage, type ExpoFileSystem, type ExpoStorageOptions } from "./expo-storage.js";
import type { ReleaseStorage } from "./storage.js";

export type { ExpoDirectory, ExpoStorageOptions } from "./expo-storage.js";

/**
 * Storage in the app's document directory on iOS and Android, through
 * expo-file-system (Expo SDK 58 or later, its `File` and `Directory` API). The
 * system does not clear the document directory, so the release stays
 * available offline.
 */
export function expoFileStorage(options: ExpoStorageOptions = {}): ReleaseStorage {
  return createExpoStorage(FileSystem as unknown as ExpoFileSystem, options);
}
