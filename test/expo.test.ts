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
function fakeExpo(fault: { rename?: (to: string) => boolean } = {}) {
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
      files.delete(destination.uri); // As Expo does, before it renames.
      if (fault.rename?.(destination.uri)) throw new Error("rename failed");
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
    assert.equal(stored.length, 5); // the manifest, two data files, the list of them and the time of the last check
    assert.ok(stored.every((uri) => uri.startsWith("file:///document/opencampingdb/") && !uri.endsWith(".tmp")));

    server.publish(makeRelease({ n: 2, places: [] }));
    const places = await openPlaces({ fetch: server.fetch, manifestUrl: MANIFEST_URL, storage: createExpoStorage(fs) });
    assert.equal((await places.update()).status, "updated");
    assert.equal(places.size, 0);
    assert.equal([...files.keys()].length, 5);

    server.setOffline(true);
    const reopened = await openPlaces({ fetch: server.fetch, manifestUrl: MANIFEST_URL, storage: createExpoStorage(fs) });
    assert.equal(reopened.info.source, "storage");
    assert.equal(reopened.size, 0);
  });

  it("keeps the last good copy when the app stops half way through replacing a file", async () => {
    const { fs, files } = fakeExpo();
    const server = fakeServer();
    server.publish(makeRelease());
    await openPlaces({ fetch: server.fetch, manifestUrl: MANIFEST_URL, storage: createExpoStorage(fs) });
    // A move with overwrite removes the target first, then renames. Stop
    // after the removal, as a killed app would.
    const manifestUri = "file:///document/opencampingdb/manifest.json";
    const staged = files.get(manifestUri)!;
    files.delete(manifestUri);
    files.set(`${manifestUri}.next`, staged);

    server.setOffline(true);
    const reopened = await openPlaces({ fetch: server.fetch, manifestUrl: MANIFEST_URL, storage: createExpoStorage(fs) });
    assert.equal(reopened.info.source, "storage");
    assert.equal(reopened.size, 8);
  });

  it("uses the directory and folder it is given, and refuses a folder that is not a plain name", async () => {
    const { fs, files } = fakeExpo();
    const cache = new fs.Directory("file:///cache");
    cache.create();
    const storage = createExpoStorage(fs, { directory: cache, folder: "ocdb" });
    await storage.write("manifest.json", new Uint8Array([1]));
    assert.deepEqual([...files.keys()], ["file:///cache/ocdb/manifest.json"]);
    assert.throws(() => createExpoStorage(fs, { folder: "../elsewhere" }), TypeError);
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

  it("keeps a copy when a rename fails, and when one fails after a run stopped half way", async () => {
    const fault: { rename?: (to: string) => boolean } = {};
    const { fs, files } = fakeExpo(fault);
    const storage = createExpoStorage(fs);
    await storage.write("manifest.json", new Uint8Array([1]));
    fault.rename = (to) => to.endsWith("/manifest.json");
    await assert.rejects(storage.write("manifest.json", new Uint8Array([2])), /rename failed/);
    assert.deepEqual(await storage.read("manifest.json"), new Uint8Array([2]));
    await assert.rejects(storage.write("manifest.json", new Uint8Array([3])), /rename failed/);
    assert.deepEqual(await storage.read("manifest.json"), new Uint8Array([2]));
    fault.rename = (to) => to.endsWith(".next");
    await assert.rejects(storage.write("manifest.json", new Uint8Array([3])), /rename failed/);
    assert.deepEqual(await storage.read("manifest.json"), new Uint8Array([2]));
    delete fault.rename;
    await storage.write("manifest.json", new Uint8Array([4]));
    assert.deepEqual(await storage.read("manifest.json"), new Uint8Array([4]));
    assert.equal(files.size, 1);
  });
});
