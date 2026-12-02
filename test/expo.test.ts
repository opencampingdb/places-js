import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { openPlaces } from "../src/index.js";
import { createExpoStorage, type ExpoFileSystem } from "../src/expo-storage.js";
import { MANIFEST_URL, fakeServer, makeRelease } from "./helpers.js";

/**
 * An in-memory stand-in for expo-file-system's File, Directory and Paths, as
 * the Expo SDK 58 reference describes them: a File or Directory is built from
 * a parent and a name, `create` throws when the file exists unless told to
 * overwrite, and `move` throws when the target exists unless told to
 * overwrite.
 */
function fakeExpo() {
  const files = new Map<string, Uint8Array>();
  const dirs = new Set<string>(["file:///document"]);
  const uri = (parts: Array<string | { uri: string }>) => parts.map((p) => (typeof p === "string" ? p : p.uri)).join("/");
  class Directory {
    readonly uri: string;
    constructor(...parts: Array<string | { uri: string }>) {
      this.uri = uri(parts);
    }
    get exists() {
      return dirs.has(this.uri);
    }
    create(options: { idempotent?: boolean } = {}) {
      if (dirs.has(this.uri) && !options.idempotent) throw new Error("directory exists");
      dirs.add(this.uri);
    }
  }
  class File {
    uri: string;
    constructor(...parts: Array<string | { uri: string }>) {
      this.uri = uri(parts);
    }
    private get parent() {
      return this.uri.slice(0, this.uri.lastIndexOf("/"));
    }
    get exists() {
      return files.has(this.uri);
    }
    async bytes() {
      const b = files.get(this.uri);
      if (!b) throw new Error("no such file");
      return b.slice();
    }
    create(options: { overwrite?: boolean } = {}) {
      if (!dirs.has(this.parent)) throw new Error("no such directory");
      if (files.has(this.uri) && !options.overwrite) throw new Error("file exists");
      files.set(this.uri, new Uint8Array(0));
    }
    async write(content: Uint8Array) {
      if (!dirs.has(this.parent)) throw new Error("no such directory");
      files.set(this.uri, content.slice());
    }
    async move(destination: File, options: { overwrite?: boolean } = {}) {
      if (files.has(destination.uri) && !options.overwrite) throw new Error("destination exists");
      const b = files.get(this.uri);
      if (!b) throw new Error("no such file");
      files.set(destination.uri, b);
      files.delete(this.uri);
      this.uri = destination.uri;
    }
    delete() {
      if (!files.delete(this.uri)) throw new Error("no such file");
    }
  }
  const fs = { File, Directory, Paths: { document: new Directory("file:///document") } } as unknown as ExpoFileSystem;
  return { fs, files };
}

describe("Expo storage", () => {
  it("keeps the release in the document directory between runs, replacing files in place", async () => {
    const { fs, files } = fakeExpo();
    const server = fakeServer();
    server.publish(makeRelease());
    await openPlaces({ fetch: server.fetch, manifestUrl: MANIFEST_URL, storage: createExpoStorage(fs) });
    const stored = [...files.keys()].sort();
    assert.equal(stored.length, 3);
    assert.ok(stored.every((uri) => uri.startsWith("file:///document/opencampingdb/") && !uri.endsWith(".tmp")));

    server.publish(makeRelease({ n: 2, places: [] }));
    const places = await openPlaces({ fetch: server.fetch, manifestUrl: MANIFEST_URL, storage: createExpoStorage(fs) });
    assert.equal(places.size, 0);
    assert.equal([...files.keys()].length, 3);

    server.setOffline(true);
    const reopened = await openPlaces({ fetch: server.fetch, manifestUrl: MANIFEST_URL, storage: createExpoStorage(fs) });
    assert.equal(reopened.info.source, "storage");
    assert.equal(reopened.size, 0);
  });

  it("answers null for a key it does not hold, and removes quietly", async () => {
    const { fs } = fakeExpo();
    const storage = createExpoStorage(fs, { folder: "data" });
    assert.equal(await storage.read("manifest.json"), null);
    await storage.remove("manifest.json");
    await storage.write("manifest.json", new Uint8Array([1, 2]));
    assert.deepEqual(await storage.read("manifest.json"), new Uint8Array([1, 2]));
    await storage.remove("manifest.json");
    assert.equal(await storage.read("manifest.json"), null);
  });
});
