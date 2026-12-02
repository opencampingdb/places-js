import type { ReleaseStorage } from "./storage.js";

/** The parts of expo-file-system's `File` class this storage uses. */
interface ExpoFile {
  readonly exists: boolean;
  bytes(): Promise<Uint8Array>;
  create(options?: { intermediates?: boolean; overwrite?: boolean }): void;
  write(content: Uint8Array): Promise<void> | void;
  move(destination: ExpoFile, options?: { overwrite?: boolean }): Promise<void> | void;
  delete(): void;
}

/** The parts of expo-file-system's `Directory` class this storage uses. */
interface ExpoDirectory {
  readonly exists: boolean;
  create(options?: { intermediates?: boolean; idempotent?: boolean }): void;
}

/** The parts of the expo-file-system module this storage uses. */
export interface ExpoFileSystem {
  File: new (...parts: Array<string | ExpoDirectory>) => ExpoFile;
  Directory: new (...parts: Array<string | ExpoDirectory>) => ExpoDirectory;
  Paths: { readonly document: ExpoDirectory };
}

export interface ExpoStorageOptions {
  /** The folder's name inside the app's document directory. Defaults to `opencampingdb`. */
  folder?: string;
}

export function createExpoStorage(fs: ExpoFileSystem, options: ExpoStorageOptions = {}): ReleaseStorage {
  const folder = options.folder ?? "opencampingdb";
  const directory = () => new fs.Directory(fs.Paths.document, folder);
  const file = (key: string) => {
    if (!/^[A-Za-z0-9._-]+$/.test(key) || key.startsWith(".")) throw new TypeError(`expoFileStorage: ${key} is not a plain file name`);
    return new fs.File(directory(), key);
  };
  return {
    async read(key) {
      const f = file(key);
      if (!f.exists) return null;
      return new Uint8Array(await f.bytes());
    },
    async write(key, bytes) {
      const dir = directory();
      if (!dir.exists) dir.create({ intermediates: true, idempotent: true });
      const temporary = file(`${key}.tmp`);
      temporary.create({ overwrite: true });
      try {
        await temporary.write(bytes);
        await temporary.move(file(key), { overwrite: true });
      } catch (error) {
        if (temporary.exists) temporary.delete();
        throw error;
      }
    },
    async remove(key) {
      const f = file(key);
      if (f.exists) f.delete();
    },
  };
}
