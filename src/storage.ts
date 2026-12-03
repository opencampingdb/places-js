/**
 * Where a Connecting app keeps its copy of a release between runs. Keys are
 * short file names such as `manifest.json`. The package writes the data files
 * first and the manifest last, so a run that stops half way leaves the last
 * good copy in place.
 */
export interface ReleaseStorage {
  /** The bytes stored under `key`, or null when there are none. */
  read(key: string): Promise<Uint8Array | null>;
  /**
   * Store `bytes` under `key`, replacing what was there. Should replace in one
   * step (write a temporary file, then rename it) so a reader never sees half
   * a file.
   */
  write(key: string, bytes: Uint8Array): Promise<void>;
  /** Remove `key`. Removing a key that is not there is not an error. */
  remove(key: string): Promise<void>;
}

/** Storage that lasts as long as the process: the default, and handy in tests and on servers. */
export function memoryStorage(): ReleaseStorage {
  const files = new Map<string, Uint8Array>();
  return {
    async read(key) {
      return files.get(key) ?? null;
    },
    async write(key, bytes) {
      files.set(key, bytes.slice());
    },
    async remove(key) {
      files.delete(key);
    },
  };
}
