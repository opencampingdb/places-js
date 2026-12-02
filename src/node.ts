import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ReleaseStorage } from "./storage.js";

/**
 * Storage in a folder on disk, for Node. Each write goes to a temporary file
 * that is then renamed over the old one, so a reader never sees half a file.
 */
export function nodeFileStorage(directory: string): ReleaseStorage {
  const path = (key: string) => {
    if (!/^[A-Za-z0-9._-]+$/.test(key) || key.startsWith(".")) throw new TypeError(`nodeFileStorage: ${key} is not a plain file name`);
    return join(directory, key);
  };
  return {
    async read(key) {
      try {
        return new Uint8Array(await readFile(path(key)));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw error;
      }
    },
    async write(key, bytes) {
      await mkdir(directory, { recursive: true });
      const target = path(key);
      const temporary = `${target}.${randomUUID()}.tmp`;
      try {
        await writeFile(temporary, bytes);
        await rename(temporary, target);
      } catch (error) {
        await rm(temporary, { force: true });
        throw error;
      }
    },
    async remove(key) {
      await rm(path(key), { force: true });
    },
  };
}
