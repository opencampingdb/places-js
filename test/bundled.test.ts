import assert from "node:assert/strict";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { gunzipSync } from "node:zlib";
import { memoryStorage, openPlaces, type BundledRelease } from "../src/index.js";
import { nodeFileStorage } from "../src/node.js";
import { ID, MANIFEST_URL, dataVersion, fakeServer, makeRelease, type Release } from "./helpers.js";

const bundle = (release: Release): BundledRelease => ({ manifest: release.manifestBytes, places: release.placesGz, merged: release.mergedGz });

const folders: string[] = [];
after(async () => {
  for (const folder of folders) await rm(folder, { recursive: true, force: true });
});
async function folder() {
  const path = await mkdtemp(join(tmpdir(), "places-test-"));
  folders.push(path);
  return path;
}

describe("starting from a bundled copy", () => {
  it("opens the bundled copy with no network", async () => {
    const server = fakeServer();
    server.setOffline(true);
    const places = await openPlaces({ fetch: server.fetch, manifestUrl: MANIFEST_URL, bundled: bundle(makeRelease()) });
    assert.equal(places.size, 8);
    assert.equal(places.info.source, "bundled");
    assert.equal(places.lastUpdate?.status, "failed");
    assert.equal(places.get(ID.merged)?.id, ID.kept);
  });

  it("makes no request with update: false", async () => {
    const server = fakeServer();
    server.publish(makeRelease({ n: 2 }));
    const places = await openPlaces({ fetch: server.fetch, manifestUrl: MANIFEST_URL, bundled: async () => bundle(makeRelease()), update: false });
    assert.deepEqual(server.requests, []);
    assert.equal(places.dataVersion, dataVersion(1));
  });

  it("moves on from the bundled copy to a newer release", async () => {
    const server = fakeServer();
    server.publish(makeRelease({ n: 2 }));
    const places = await openPlaces({ fetch: server.fetch, manifestUrl: MANIFEST_URL, bundled: bundle(makeRelease()) });
    assert.equal(places.dataVersion, dataVersion(2));
    assert.equal(places.lastUpdate?.status, "updated");
  });

  it("prefers a newer bundled copy to an older stored one, and a newer stored one to an older bundled one", async () => {
    const storage = memoryStorage();
    const server = fakeServer();
    server.publish(makeRelease({ n: 2 }));
    await openPlaces({ fetch: server.fetch, manifestUrl: MANIFEST_URL, storage });

    const older = await openPlaces({ fetch: server.fetch, manifestUrl: MANIFEST_URL, storage, bundled: bundle(makeRelease({ n: 1 })), update: false });
    assert.equal(older.dataVersion, dataVersion(2));
    assert.equal(older.info.source, "storage");

    const newer = await openPlaces({ fetch: server.fetch, manifestUrl: MANIFEST_URL, storage, bundled: bundle(makeRelease({ n: 3 })), update: false });
    assert.equal(newer.dataVersion, dataVersion(3));
    assert.equal(newer.info.source, "bundled");
  });

  it("refuses a bundled copy of an unknown format or with a bad checksum, and downloads instead", async () => {
    for (const bad of [bundle(makeRelease({ formatVersion: 14 })), { ...bundle(makeRelease()), places: makeRelease({ places: [] }).placesGz }]) {
      const server = fakeServer();
      server.publish(makeRelease({ n: 2 }));
      const places = await openPlaces({ fetch: server.fetch, manifestUrl: MANIFEST_URL, bundled: bad });
      assert.equal(places.dataVersion, dataVersion(2));
      assert.equal(places.info.source, "download");
    }
  });
});

describe("Node file system storage", () => {
  it("keeps the release on disk between runs", async () => {
    const dir = await folder();
    const server = fakeServer();
    server.publish(makeRelease());
    await openPlaces({ fetch: server.fetch, manifestUrl: MANIFEST_URL, storage: nodeFileStorage(dir) });
    assert.equal((await readdir(dir)).filter((f) => f.endsWith(".tmp")).length, 0);

    server.setOffline(true);
    const reopened = await openPlaces({ fetch: server.fetch, manifestUrl: MANIFEST_URL, storage: nodeFileStorage(dir) });
    assert.equal(reopened.info.source, "storage");
    assert.equal(reopened.size, 8);
  });

  it("does not open a stored file that was damaged, and downloads again", async () => {
    const dir = await folder();
    const server = fakeServer();
    const release = server.publish(makeRelease());
    await openPlaces({ fetch: server.fetch, manifestUrl: MANIFEST_URL, storage: nodeFileStorage(dir) });
    const placesFile = (await readdir(dir)).find((f) => f.startsWith("places-"))!;
    await writeFile(join(dir, placesFile), "damaged");

    server.requests.length = 0;
    const reopened = await openPlaces({ fetch: server.fetch, manifestUrl: MANIFEST_URL, storage: nodeFileStorage(dir) });
    assert.equal(reopened.info.source, "download");
    assert.ok(server.requests.includes(release.placesUrl));
  });
});

describe("a runtime without DecompressionStream or crypto.subtle, as in React Native", () => {
  it("asks for a gunzip, then reads and checks the release with it", async () => {
    const decompression = Object.getOwnPropertyDescriptor(globalThis, "DecompressionStream");
    const crypto = Object.getOwnPropertyDescriptor(globalThis, "crypto");
    Object.defineProperty(globalThis, "DecompressionStream", { value: undefined, configurable: true, writable: true });
    Object.defineProperty(globalThis, "crypto", { value: undefined, configurable: true, writable: true });
    try {
      const server = fakeServer();
      const release = server.publish(makeRelease());
      await assert.rejects(openPlaces({ fetch: server.fetch, manifestUrl: MANIFEST_URL }), TypeError);

      const places = await openPlaces({ fetch: server.fetch, manifestUrl: MANIFEST_URL, gunzip: (bytes) => new Uint8Array(gunzipSync(bytes)) });
      assert.equal(places.size, 8);

      server.damage(release.placesUrl);
      await assert.rejects(openPlaces({ fetch: server.fetch, manifestUrl: MANIFEST_URL, gunzip: (bytes) => new Uint8Array(gunzipSync(bytes)) }), {
        name: "OpenError",
        reason: "checksum",
      });
    } finally {
      if (decompression) Object.defineProperty(globalThis, "DecompressionStream", decompression);
      if (crypto) Object.defineProperty(globalThis, "crypto", crypto);
    }
  });
});
