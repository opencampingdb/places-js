import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { CHECK_INTERVAL_MS, memoryStorage, openPlaces, type FetchLike, type ReleaseStorage, type UpdateResult } from "../src/index.js";
import { ID, MANIFEST_URL, dataVersion, fakeServer, fixturePlaces, makeRelease, waitFor } from "./helpers.js";

/** Release 2: the named camp renamed and one place added. */
function release2() {
  const places = fixturePlaces().map((p) => (p.id === ID.namedCamp ? { ...p, name: "Wattle Flat Camping Area" } : p));
  places.push({ ...fixturePlaces()[0]!, id: "ocdb_01J00000000000000000000010", name: "New Camp" });
  return makeRelease({ n: 2, places });
}

async function openRelease1(storage: ReleaseStorage = memoryStorage()) {
  const server = fakeServer();
  server.publish(makeRelease());
  const places = await openPlaces({ fetch: server.fetch, manifestUrl: MANIFEST_URL, storage });
  server.requests.length = 0;
  return { server, places, storage };
}

describe("checking for an update", () => {
  it("downloads nothing but the manifest when data_version has not changed", async () => {
    const { server, places } = await openRelease1();
    const result = await places.update();
    assert.deepEqual(result, { status: "up_to_date", dataVersion: dataVersion(1) });
    assert.deepEqual(server.requests, [MANIFEST_URL]);
  });

  it("downloads and opens a release with a new data_version", async () => {
    const { server, places } = await openRelease1();
    const next = server.publish(release2());
    const result = await places.update();
    assert.deepEqual(result, { status: "updated", dataVersion: dataVersion(2), stored: true });
    assert.deepEqual(server.requests, [MANIFEST_URL, next.placesUrl, next.mergedUrl]);
    assert.equal(places.size, 9);
    assert.equal(places.get(ID.namedCamp)?.name, "Wattle Flat Camping Area");
    assert.equal(places.info.source, "download");
    assert.deepEqual(places.lastUpdate, result);
  });

  it("keeps the open release when the new one fails its checksum", async () => {
    const { server, places } = await openRelease1();
    const next = server.publish(release2());
    server.damage(next.placesUrl);
    const result = await places.update();
    assert.equal(result.status, "failed");
    assert.equal(result.reason, "checksum");
    assert.equal(result.dataVersion, dataVersion(1));
    assert.equal(places.get(ID.namedCamp)?.name, "Wattle Flat Camp");
  });

  it("refuses an unknown format_version and keeps the last good copy, in memory and in storage", async () => {
    const storage = memoryStorage();
    const { server, places } = await openRelease1(storage);
    server.publish(makeRelease({ n: 2, formatVersion: 14 }));
    const result = await places.update();
    assert.equal(result.status, "format_unsupported");
    assert.equal(result.dataVersion, dataVersion(1));
    assert.deepEqual(server.requests, [MANIFEST_URL]);
    assert.equal(places.size, 8);

    server.setOffline(true);
    const reopened = await openPlaces({ fetch: server.fetch, manifestUrl: MANIFEST_URL, storage, update: false });
    assert.equal(reopened.dataVersion, dataVersion(1));
    assert.equal((await reopened.update()).reason, "network");
  });

  it("checks on open at most once an hour, and always on update()", async () => {
    const storage = memoryStorage();
    const { server } = await openRelease1(storage);
    server.publish(release2());
    const reopened = await openPlaces({ fetch: server.fetch, manifestUrl: MANIFEST_URL, storage });
    assert.deepEqual(server.requests, []);
    assert.equal(reopened.lastUpdate, null);
    assert.equal(reopened.dataVersion, dataVersion(1));
    assert.equal((await reopened.update()).status, "updated");

    await storage.write("last-check.json", new TextEncoder().encode(JSON.stringify({ checked_at: Date.now() - CHECK_INTERVAL_MS - 1 })));
    server.publish(makeRelease({ n: 3 }));
    const later = await openPlaces({ fetch: server.fetch, manifestUrl: MANIFEST_URL, storage });
    assert.equal(later.dataVersion, dataVersion(2));
    assert.equal((await later.update()).dataVersion, dataVersion(3));
    assert.equal(later.dataVersion, dataVersion(3));
  });

  it("opens a stored copy at once and checks for a newer release afterwards, without waiting for it", async () => {
    const storage = memoryStorage();
    await openRelease1(storage);
    let answer: (() => void) | null = null;
    const server = fakeServer();
    server.publish(release2());
    // A network that holds every request until the test lets it go.
    const slowFetch: FetchLike = (url, init) => new Promise((resolve) => (answer = () => resolve(server.fetch(url, init))));
    const heard: UpdateResult[] = [];
    await storage.remove("last-check.json");
    const places = await openPlaces({ fetch: slowFetch, manifestUrl: MANIFEST_URL, storage, onUpdate: (result) => {
        heard.push(result);
      },
    });
    assert.equal(places.dataVersion, dataVersion(1));
    assert.equal(places.info.source, "storage");
    assert.equal(places.lastUpdate, null);
    assert.ok(answer, "the check for a newer release has started");

    const pending = places.update();
    for (let i = 0; i < 3; i++) {
      while (!answer) await new Promise((r) => setImmediate(r));
      const go: () => void = answer;
      answer = null;
      go();
      await new Promise((r) => setImmediate(r));
    }
    const result = await pending;
    assert.deepEqual(result, { status: "updated", dataVersion: dataVersion(2), stored: true });
    assert.deepEqual(heard, [result]);
    assert.equal(places.get(ID.namedCamp)?.name, "Wattle Flat Camping Area");
  });

  it("tells onUpdate about every finished check and ignores an error it throws", async () => {
    const storage = memoryStorage();
    const { server } = await openRelease1(storage);
    const heard: string[] = [];
    const places = await openPlaces({
      fetch: server.fetch,
      manifestUrl: MANIFEST_URL,
      storage,
      update: false,
      onUpdate: (result) => {
        heard.push(result.status);
        throw new Error("the app's handler failed");
      },
    });
    assert.deepEqual(await places.update(), { status: "up_to_date", dataVersion: dataVersion(1) });
    server.setOffline(true);
    assert.equal((await places.update()).reason, "network");
    assert.deepEqual(heard, ["up_to_date", "failed"]);
  });

  it("lets onUpdate start a new check, and ignores a handler whose promise rejects", async () => {
    const storage = memoryStorage();
    const { server } = await openRelease1(storage);
    server.setOffline(true);
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      const retry: { check: Promise<UpdateResult> | null } = { check: null };
      const places = await openPlaces({
        fetch: server.fetch,
        manifestUrl: MANIFEST_URL,
        storage,
        update: false,
        onUpdate: async (result) => {
          if (result.status === "failed" && !retry.check) {
            server.setOffline(false);
            server.publish(release2());
            retry.check = places.update();
          }
          throw new Error("the app's async handler failed");
        },
      });
      assert.equal((await places.update()).status, "failed");
      assert.ok(retry.check, "onUpdate started a new check");
      assert.equal((await retry.check).status, "updated");
      assert.equal(places.dataVersion, dataVersion(2));
      await new Promise((r) => setImmediate(r));
      assert.deepEqual(unhandled, []);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("never moves back to an older release, from a download or from a bundled copy", async () => {
    const storage = memoryStorage();
    const server = fakeServer();
    server.publish(release2());
    const places = await openPlaces({ fetch: server.fetch, manifestUrl: MANIFEST_URL, storage });
    // A stale, replayed or re-pointed "latest" manifest names release 1.
    server.publish(makeRelease());
    server.requests.length = 0;
    assert.deepEqual(await places.update(), { status: "older_release", dataVersion: dataVersion(2) });
    assert.deepEqual(server.requests, [MANIFEST_URL]);
    assert.equal(places.size, 9);
    const reopened = await openPlaces({ fetch: server.fetch, manifestUrl: MANIFEST_URL, storage, update: false });
    assert.equal(reopened.dataVersion, dataVersion(2));

    // An app whose bundled copy is newer than the latest release keeps it.
    const bundled = makeRelease({ n: 3 });
    const fromBundle = await openPlaces({ fetch: server.fetch, manifestUrl: MANIFEST_URL, bundled: { manifest: bundled.manifestBytes, places: bundled.placesGz, merged: bundled.mergedGz }, update: false });
    server.publish(release2());
    server.requests.length = 0;
    assert.deepEqual(await fromBundle.update(), { status: "older_release", dataVersion: dataVersion(3) });
    assert.deepEqual(server.requests, [MANIFEST_URL]);
    assert.equal(fromBundle.info.source, "bundled");
  });

  it("prefers the stored copy to a bundled one when either release time cannot be read", async () => {
    const unreadable = makeRelease({ n: 2, dataVersion: "unreadable-release", generated: "not a time" });
    const cases = [
      { stored: unreadable, bundled: makeRelease({ n: 1 }) },
      { stored: release2(), bundled: makeRelease({ n: 3, dataVersion: "unreadable-release", generated: "not a time" }) },
    ];
    for (const { stored, bundled } of cases) {
      const storage = memoryStorage();
      const server = fakeServer();
      server.publish(stored);
      await openPlaces({ fetch: server.fetch, manifestUrl: MANIFEST_URL, storage });
      server.setOffline(true);
      const places = await openPlaces({ fetch: server.fetch, manifestUrl: MANIFEST_URL, storage, bundled: { manifest: bundled.manifestBytes, places: bundled.placesGz, merged: bundled.mergedGz }, update: false });
      assert.equal(places.dataVersion, stored.manifest.data_version);
      assert.equal(places.info.source, "storage");
    }
  });

  it("ignores a release time more than a day ahead, so it never refuses a later update", async () => {
    const storage = memoryStorage();
    const server = fakeServer();
    server.publish(makeRelease({ n: 9, dataVersion: "20991201T000000Z-0000009", generated: "2099-12-01T00:00:00Z" }));
    const places = await openPlaces({ fetch: server.fetch, manifestUrl: MANIFEST_URL, storage });
    server.publish(release2());
    assert.deepEqual(await places.update(), { status: "updated", dataVersion: dataVersion(2), stored: true });
    assert.equal(places.size, 9);
  });

  it("answers a 404 as network, naming the status in message", async () => {
    const storage = memoryStorage();
    const { server } = await openRelease1(storage);
    const missing = MANIFEST_URL.replace(/manifest\.json$/, "missing.json");
    const places = await openPlaces({ fetch: server.fetch, manifestUrl: missing, storage, update: false });
    const result = await places.update();
    assert.equal(result.status, "failed");
    assert.equal(result.reason, "network");
    assert.match(result.message ?? "", /HTTP 404/);
    assert.equal(places.dataVersion, dataVersion(1));
  });

  it("keeps the open release when the network fails", async () => {
    const { server, places } = await openRelease1();
    server.publish(release2());
    server.setOffline(true);
    const result = await places.update();
    assert.equal(result.status, "failed");
    assert.equal(result.reason, "network");
    assert.equal(places.dataVersion, dataVersion(1));
  });

  it("keeps the open release when the manifest is not one it can read", async () => {
    const { server, places } = await openRelease1();
    server.publish(makeRelease({ n: 2, edit: (m) => delete m.places }));
    const result = await places.update();
    assert.equal(result.status, "failed");
    assert.equal(result.reason, "manifest");
    assert.equal(places.dataVersion, dataVersion(1));
  });

  it("opens a new release that checks out but cannot be stored, and says it was not stored", async () => {
    const storage = memoryStorage();
    const { server } = await openRelease1(storage);
    server.publish(release2());
    const failing: ReleaseStorage = { ...storage, write: async () => Promise.reject(new Error("disk full")) };
    const reopened = await openPlaces({ fetch: server.fetch, manifestUrl: MANIFEST_URL, storage: failing, update: false });
    const result = await reopened.update();
    assert.deepEqual(result, { status: "updated", dataVersion: dataVersion(2), stored: false, message: "disk full" });
    assert.equal(reopened.dataVersion, dataVersion(2));

    const again = await openPlaces({ fetch: server.fetch, manifestUrl: MANIFEST_URL, storage, update: false });
    assert.equal(again.dataVersion, dataVersion(1));
  });

  it("waits a day to check on open after a release could not be stored, as each check downloads it", async () => {
    const { server, storage } = await openRelease1();
    server.publish(release2());
    const failing: ReleaseStorage = { ...storage, write: async (key, bytes) => (key === "last-check.json" ? storage.write(key, bytes) : Promise.reject(new Error("disk full"))) };
    const places = await openPlaces({ fetch: server.fetch, manifestUrl: MANIFEST_URL, storage: failing, update: false });
    assert.equal((await places.update()).stored, false);
    const noted = JSON.parse(new TextDecoder().decode((await storage.read("last-check.json"))!));
    assert.equal(noted.full, true);
    for (const [hours, checks] of [
      [23, false],
      [25, true],
    ] as const) {
      await storage.write("last-check.json", new TextEncoder().encode(JSON.stringify({ ...noted, checked_at: Date.now() - hours * 3_600_000 })));
      server.requests.length = 0;
      const again = await openPlaces({ fetch: server.fetch, manifestUrl: MANIFEST_URL, storage });
      if (checks) await waitFor(() => assert.equal(again.lastUpdate?.stored, true));
      else assert.deepEqual(server.requests, []);
    }
  });

  it("stores a release that could not be stored on a later check, without another download", async () => {
    const { storage, keys, fails } = faultyStorage();
    const { server, places } = await openRelease1(storage);
    // The manifest is written last, so the data files of a release that is not stored are left behind.
    fails.write = (key) => key === "manifest.json";
    server.publish(release2());
    assert.equal((await places.update()).stored, false);
    const third = server.publish(makeRelease({ n: 3, places: fixturePlaces().slice(1) }));
    assert.equal((await places.update()).stored, false);
    assert.equal((await places.update()).status, "up_to_date");
    server.requests.length = 0;
    delete fails.write;
    assert.equal((await places.update()).status, "up_to_date");
    assert.deepEqual(server.requests, [MANIFEST_URL]);
    const sha = (entry: unknown) => (entry as { sha256: string }).sha256;
    assert.deepEqual([...keys].sort(), ["files.json", "last-check.json", "manifest.json", `merged-${sha(third.manifest.merged)}.ndjson.gz`, `places-${sha(third.manifest.places)}.ndjson.gz`].sort());

    server.setOffline(true);
    const again = await openPlaces({ fetch: server.fetch, manifestUrl: MANIFEST_URL, storage, update: false });
    assert.equal(again.dataVersion, dataVersion(3));
  });

  /** Storage whose reads, writes and removes can be made to fail, and the keys it holds. */
  function faultyStorage() {
    const files = memoryStorage();
    const keys = new Set<string>();
    const fails: { read?: (key: string) => boolean; write?: (key: string) => boolean; remove?: (key: string) => boolean } = {};
    const storage: ReleaseStorage = {
      read: async (key) => {
        if (fails.read?.(key)) throw new Error("unreadable");
        return files.read(key);
      },
      write: async (key, bytes) => {
        if (fails.write?.(key)) throw new Error("disk full");
        keys.add(key);
        await files.write(key, bytes);
      },
      remove: async (key) => {
        if (fails.remove?.(key)) throw new Error("busy");
        keys.delete(key);
        await files.remove(key);
      },
    };
    return { storage, keys, fails };
  }
  const releaseN = (n: number) => ({ n, places: fixturePlaces().slice(n - 1) });

  it("never removes the stored copy's files when its manifest cannot be read for a moment", async () => {
    const { storage, fails } = faultyStorage();
    const { server, places } = await openRelease1(storage);
    fails.write = (key) => key === "manifest.json";
    server.publish(makeRelease(releaseN(2))); // Its merged file is release 1's too.
    assert.equal((await places.update()).stored, false);
    fails.write = () => true;
    // The first read, the second, and so on: none may pass for there being no manifest.
    for (const failing of [1, 2, 3]) {
      let reads = 0;
      fails.read = (key) => key === "manifest.json" && ++reads === failing;
      server.publish(makeRelease({ ...releaseN(2 + failing), merged: [] }));
      assert.equal((await places.update()).stored, false);
    }
    delete fails.read;
    server.setOffline(true);
    assert.equal((await openPlaces({ fetch: server.fetch, manifestUrl: MANIFEST_URL, storage, update: false })).dataVersion, dataVersion(1));
  });

  it("removes the replaced release's files later when the stored manifest could not be read", async () => {
    const { storage, keys, fails } = faultyStorage();
    const { server, places } = await openRelease1(storage);
    for (const n of [2, 3]) {
      let reads = 0;
      if (n === 2) fails.read = (key) => key === "manifest.json" && ++reads === 1;
      else delete fails.read;
      server.publish(makeRelease(releaseN(n)));
      assert.equal((await places.update()).stored, true);
    }
    assert.equal([...keys].filter((key) => key.startsWith("places-")).length, 1);
  });

  it("removes the replaced release's files when the run stopped just after the new manifest was written", async () => {
    const { storage, keys } = faultyStorage();
    const { server } = await openRelease1(storage);
    // From the manifest's write on nothing more happens, as when the app is stopped there.
    let stopped = () => {};
    const manifestWritten = new Promise<void>((resolve) => (stopped = resolve));
    const mortal: ReleaseStorage = {
      ...storage,
      write: async (key, bytes) => {
        await storage.write(key, bytes);
        if (key !== "manifest.json") return;
        stopped();
        await new Promise(() => {});
      },
    };
    server.publish(makeRelease(releaseN(2)));
    void (await openPlaces({ fetch: server.fetch, manifestUrl: MANIFEST_URL, storage: mortal, update: false })).update();
    await manifestWritten;
    const places = await openPlaces({ fetch: server.fetch, manifestUrl: MANIFEST_URL, storage, update: false });
    assert.equal(places.dataVersion, dataVersion(2));
    server.publish(makeRelease(releaseN(3)));
    assert.equal((await places.update()).stored, true);
    assert.equal([...keys].filter((key) => key.startsWith("places-")).length, 1);
  });

  for (const how of ["the app restarts", "a file could not be removed"]) {
    it(`removes the files of releases that were never stored, even when ${how}`, async () => {
      const { storage, keys, fails } = faultyStorage();
      const opened = await openRelease1(storage);
      const { server } = opened;
      let places = opened.places;
      fails.write = (key) => key === "manifest.json";
      for (const n of [2, 3, 4]) {
        server.publish(makeRelease(releaseN(n)));
        assert.equal((await places.update()).stored, false);
        if (how === "the app restarts") places = await openPlaces({ fetch: server.fetch, manifestUrl: MANIFEST_URL, storage, update: false });
        else fails.remove = () => n === 2;
      }
      delete fails.write;
      server.publish(makeRelease(releaseN(5)));
      assert.equal((await places.update()).stored, true);
      assert.equal([...keys].filter((key) => key.startsWith("places-")).length, 1);
    });
  }

  it("checks on open when the last check is in the future, was stopped or could not reach the manifest", async () => {
    const storage = memoryStorage();
    const { server } = await openRelease1(storage);
    const open = (update: boolean) => openPlaces({ fetch: server.fetch, manifestUrl: MANIFEST_URL, storage, update });
    const lastCheck = async () => JSON.parse(new TextDecoder().decode((await storage.read("last-check.json"))!)).checked_at as number;
    const setChecked = (at: number) => storage.write("last-check.json", new TextEncoder().encode(JSON.stringify({ checked_at: at })));
    await setChecked(Date.now() + 86_400_000);
    server.requests.length = 0;
    const due = await open(true);
    assert.deepEqual(server.requests, [MANIFEST_URL]);
    await due.update();

    await setChecked(0);
    const places = await open(false);
    server.publish(release2());
    const stop = new AbortController();
    const stopping: typeof server.fetch = async (url, init) => {
      const res = await server.fetch(url, init);
      stop.abort();
      return res;
    };
    const stopped = await openPlaces({ fetch: stopping, manifestUrl: MANIFEST_URL, storage, update: false });
    await stopped.update({ signal: stop.signal });
    assert.equal(await lastCheck(), 0);

    server.setOffline(true);
    assert.equal((await places.update()).reason, "network");
    assert.equal(await lastCheck(), 0);
  });

  it("opens the first download even when storage cannot write", async () => {
    const server = fakeServer();
    server.publish(makeRelease());
    const failing: ReleaseStorage = { ...memoryStorage(), write: async () => Promise.reject(new Error("read-only")) };
    const places = await openPlaces({ fetch: server.fetch, manifestUrl: MANIFEST_URL, storage: failing });
    assert.equal(places.size, 8);
    assert.deepEqual(places.lastUpdate, { status: "updated", dataVersion: dataVersion(1), stored: false, message: "read-only" });
  });

  it("shares one download between calls made at the same time", async () => {
    const { server, places } = await openRelease1();
    server.publish(release2());
    const [a, b] = await Promise.all([places.update(), places.update()]);
    assert.deepEqual(a, b);
    assert.equal(server.requests.filter((url) => url === MANIFEST_URL).length, 1);
  });

  it("stores the new release so the next run opens it without a download", async () => {
    const storage = memoryStorage();
    const { server, places } = await openRelease1(storage);
    server.publish(release2());
    await places.update();
    server.requests.length = 0;
    const reopened = await openPlaces({ fetch: server.fetch, manifestUrl: MANIFEST_URL, storage, update: false });
    assert.deepEqual(server.requests, []);
    assert.equal(reopened.dataVersion, dataVersion(2));
    assert.equal(reopened.info.source, "storage");
  });

  it("removes the old release's files from storage once the new one is stored", async () => {
    const keys = new Set<string>();
    const inner = memoryStorage();
    const storage: ReleaseStorage = {
      read: (key) => inner.read(key),
      write: async (key, bytes) => {
        keys.add(key);
        await inner.write(key, bytes);
      },
      remove: async (key) => {
        keys.delete(key);
        await inner.remove(key);
      },
    };
    const { server, places } = await openRelease1(storage);
    const next = server.publish(release2());
    await places.update();
    const sha = (entry: unknown) => (entry as { sha256: string }).sha256;
    keys.delete("last-check.json");
    keys.delete("files.json");
    assert.deepEqual([...keys].sort(), ["manifest.json", `merged-${sha(next.manifest.merged)}.ndjson.gz`, `places-${sha(next.manifest.places)}.ndjson.gz`].sort());
  });
});
