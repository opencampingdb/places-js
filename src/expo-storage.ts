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
export interface ExpoDirectory {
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
  /**
   * The directory to keep the folder in, such as `Paths.cache` from
   * expo-file-system. Defaults to `Paths.document`, which the system never
   * clears, so the data stays available offline. On iOS the document
   * directory is backed up; the cache directory is not, but the system may
   * clear it when space runs low.
   */
  directory?: ExpoDirectory | undefined;
  /** The folder's name inside the directory. Defaults to `opencampingdb`. */
  folder?: string | undefined;
}

const plainName = /^[A-Za-z0-9_-][A-Za-z0-9._-]*$/;
let sequence = 0;

export function createExpoStorage(fs: ExpoFileSystem, options: ExpoStorageOptions = {}): ReleaseStorage {
  const folder = options.folder ?? "opencampingdb";
  if (!plainName.test(folder)) throw new TypeError(`expoFileStorage: ${folder} is not a plain folder name`);
  const directory = () => new fs.Directory(options.directory ?? fs.Paths.document, folder);
  const file = (name: string) => new fs.File(directory(), name);
  const checked = (key: string) => {
    if (!plainName.test(key)) throw new TypeError(`expoFileStorage: ${key} is not a plain file name`);
    return key;
  };
  // expo-file-system's move with overwrite deletes the target before it
  // renames, so a run stopped between the two leaves only the new copy under
  // its `.next` name. Reading falls back to it: it was complete before the
  // move started, and every file is checked against the manifest anyway.
  const next = (key: string) => file(`${key}.next`);
  return {
    async read(key) {
      for (const f of [file(checked(key)), next(key)]) {
        if (f.exists) return new Uint8Array(await f.bytes());
      }
      return null;
    },
    async write(key, bytes) {
      const dir = directory();
      if (!dir.exists) dir.create({ intermediates: true, idempotent: true });
      const target = file(checked(key));
      // A temporary name of its own for each write, so two writes never share one.
      const name = `${key}.${Date.now()}-${++sequence}.tmp`;
      const temporary = file(name);
      try {
        temporary.create({ overwrite: true });
        await temporary.write(bytes);
        const staged = next(key);
        // Left by a run stopped before the last step: the only copy, so it is put in place before its name is used again.
        if (!target.exists && staged.exists) await next(key).move(file(key));
        await temporary.move(staged, { overwrite: true });
        await staged.move(target, { overwrite: true });
      } catch (error) {
        // A moved File names where it went, so `temporary` may now be the `.next` file, the only copy when the last step failed.
        const left = file(name);
        if (left.exists) left.delete();
        throw error;
      }
    },
    async remove(key) {
      for (const f of [file(checked(key)), next(key)]) {
        if (f.exists) f.delete();
      }
    },
  };
}
