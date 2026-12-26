import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { describe, it } from "node:test";
import { gunzipSync, gzipSync } from "node:zlib";
import { createExpoSqliteHost, type ExpoSqliteFileSystem, type ExpoSqliteModule, type StreamingGunzip } from "../src/expo-sqlite-host.js";

/** An in-memory stand-in for the parts of expo-file-system's File and Directory the SQLite host uses. */
function fakeFiles() {
  const files = new Map<string, Uint8Array>();
  const dirs = new Set<string>(["file:///document", "file:///cache"]);
  const uri = (parts: Array<string | { uri: string }>) => parts.map((p) => (typeof p === "string" ? p : p.uri)).join("/");
  let reads = 0;
  class Directory {
    readonly uri: string;
    constructor(...parts: Array<string | { uri: string }>) {
      this.uri = uri(parts);
    }
    get exists() {
      return dirs.has(this.uri);
    }
    create() {
      dirs.add(this.uri);
    }
    list() {
      return [...files.keys()].filter((k) => k.startsWith(`${this.uri}/`)).map((k) => ({ name: k.slice(this.uri.length + 1) }));
    }
  }
  class File {
    uri: string;
    constructor(...parts: Array<string | { uri: string }>) {
      this.uri = uri(parts);
    }
    get exists() {
      return files.has(this.uri);
    }
    get size() {
      return files.get(this.uri)?.length ?? 0;
    }
    create() {
      files.set(this.uri, new Uint8Array(0));
    }
    delete() {
      if (!files.delete(this.uri)) throw new Error("no such file");
    }
    async bytes() {
      return files.get(this.uri)!.slice();
    }
    async write(bytes: Uint8Array) {
      files.set(this.uri, bytes.slice());
    }
    async move(to: File) {
      files.set(to.uri, files.get(this.uri)!);
      files.delete(this.uri);
    }
    async digest() {
      return createHash("sha256").update(files.get(this.uri)!).digest("hex");
    }
    open() {
      let offset = 0;
      const at = this.uri;
      return {
        async readBytes(length: number) {
          reads++;
          const all = files.get(at)!;
          const out = all.slice(offset, offset + length);
          offset += out.length;
          return out;
        },
        async writeBytes(bytes: Uint8Array) {
          const all = files.get(at)!;
          const next = new Uint8Array(all.length + bytes.length);
          next.set(all);
          next.set(bytes, all.length);
          files.set(at, next);
        },
        close() {},
      };
    }
    static async downloadFileAsync() {
      throw new Error("no network in this test");
    }
  }
  const fs = { File, Directory, Paths: { document: new Directory("file:///document"), cache: new Directory("file:///cache") } } as unknown as ExpoSqliteFileSystem;
  return { fs, files, reads: () => reads };
}

/** A streaming gunzip as fflate's Gunzip behaves, made from zlib: it hears pieces and answers once the last arrives. */
const TestGunzip = class {
  private readonly pieces: Uint8Array[] = [];
  constructor(private readonly ondata: (data: Uint8Array, final: boolean) => void) {}
  push(chunk: Uint8Array, final = false) {
    this.pieces.push(chunk);
    if (final) this.ondata(new Uint8Array(gunzipSync(Buffer.concat(this.pieces))), true);
  }
} as StreamingGunzip;

const noSqlite = {} as ExpoSqliteModule;

describe("the Expo SQLite host", () => {
  it("gunzips a file a piece at a time, whatever its length", async () => {
    for (const size of [0, 1000, 256 * 1024 * 4]) {
      const { fs, files, reads } = fakeFiles();
      const host = createExpoSqliteHost(fs, noSqlite, null, { gunzip: TestGunzip });
      const plain = new Uint8Array(randomBytes(size));
      const packed = new Uint8Array(gzipSync(plain));
      await host.write("in.gz", packed);
      await host.gunzip("in.gz", "out.db", size);
      assert.deepEqual(files.get("file:///document/opencampingdb-sqlite/out.db"), plain);
      assert.ok(reads() >= Math.ceil(packed.length / (256 * 1024)), "read in pieces");
      assert.deepEqual(await host.check("in.gz"), { bytes: packed.length, sha256: createHash("sha256").update(packed).digest("hex") });
    }
  });

  it("stops a gunzip once it unpacks to more than the limit", async () => {
    const { fs } = fakeFiles();
    const host = createExpoSqliteHost(fs, noSqlite, null, { gunzip: TestGunzip });
    await host.write("in.gz", new Uint8Array(gzipSync(new Uint8Array(1001))));
    await assert.rejects(host.gunzip("in.gz", "out.db", 1000), /more than 1000 bytes/);
  });

  it("answers what SQLite's quick check does, on a connection it closes", async () => {
    for (const answer of ["ok", "*** in database main ***"]) {
      const { fs } = fakeFiles();
      let closed = 0;
      const db = {
        getAllAsync: async (sql: string) => (sql === "PRAGMA quick_check(1)" ? [{ quick_check: answer }] : []),
        closeAsync: async () => void closed++,
      };
      const host = createExpoSqliteHost(fs, { openDatabaseAsync: async () => db } as unknown as ExpoSqliteModule, null, { gunzip: TestGunzip });
      assert.equal(await host.quickCheck!("ocdb-a.db"), answer);
      assert.equal(closed, 1);
    }
  });

  it("lists and removes files in its own folder, with a database's journal", async () => {
    const { fs, files } = fakeFiles();
    const host = createExpoSqliteHost(fs, noSqlite, null, { gunzip: TestGunzip, folder: "data" });
    await host.write("ocdb-a.db", new Uint8Array([1]));
    await host.write("ocdb-a.db-journal", new Uint8Array([1]));
    assert.deepEqual((await host.list()).sort(), ["ocdb-a.db", "ocdb-a.db-journal"]);
    await host.remove("ocdb-a.db");
    assert.deepEqual([...files.keys()], []);
    await assert.rejects(host.remove("../elsewhere"), TypeError);
  });

  it("asks for a gunzip", () => {
    const { fs } = fakeFiles();
    assert.throws(() => createExpoSqliteHost(fs, noSqlite, null, {} as never), TypeError);
  });
});
