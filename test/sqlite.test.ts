import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { copyFileSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { gzipSync } from "node:zlib";
import { OpenError, SUPPORTED_LAYOUT_VERSIONS, openPlaces, type Places } from "../src/index.js";
import { ID, MANIFEST_URL, dataVersion, fakeServer, fixturePlaces, makeRelease, waitFor } from "./helpers.js";
import { makeSqliteRelease, nodeSqliteHost, publish, removeTemporaryFolders, sqlite, temporaryFolder, type SqliteRelease } from "./sqlite-helpers.js";

const skip = sqlite ? false : "node:sqlite is not in this Node";
after(removeTemporaryFolders);

/** Release 2: the named camp renamed and one place added. */
const release2Places = () => {
  const places = fixturePlaces().map((p) => (p.id === ID.namedCamp ? { ...p, name: "Wattle Flat Camping Area" } : p));
  places.push({ ...fixturePlaces()[0]!, id: "ocdb_01J00000000000000000000010", name: "New Camp" });
  return places;
};

async function openFirst(layout: number, extra: { bundled?: SqliteRelease } = {}) {
  const server = fakeServer();
  const release = publish(server, makeSqliteRelease({ layout }));
  const folder = temporaryFolder();
  const host = nodeSqliteHost(folder, server.fetch, extra);
  const places = await openPlaces({ fetch: server.fetch, manifestUrl: MANIFEST_URL, sqlite: host });
  server.requests.length = 0;
  return { server, release, folder, host, places };
}

const reopen = (folder: string, server: ReturnType<typeof fakeServer>, options: { update?: boolean } = {}) =>
  openPlaces({ fetch: server.fetch, manifestUrl: MANIFEST_URL, sqlite: nodeSqliteHost(folder, server.fetch), ...options });

/** What a Connecting app sees, to compare the two backends. */
function answers(places: Places) {
  const near = (lat: number, lon: number, options = {}) => places.near(lat, lon, options).map(({ place, distanceKm }) => [place.id, distanceKm.toFixed(9)]);
  return {
    size: places.size,
    all: places.all().map((p) => p.id),
    dataVersion: places.dataVersion,
    attribution: places.attribution,
    info: { ...places.info, source: undefined },
    near: [
      near(-35, 149),
      near(-35, 149, { radiusKm: 2, groups: ["overnight"] }),
      near(-35, 149, { kinds: ["public_toilet", "dump_point"] }),
      near(-35, 149, { radiusKm: 5000, limit: 3 }),
      near(-35, 149, { radiusKm: 20000 }),
      near(-35, 149, { kinds: [] }),
      near(-35, 149, { limit: 0 }),
    ],
    get: [ID.namedCamp, ID.merged, ID.removed, ID.unknownKind].map((id) => places.get(id)),
    resolve: [ID.namedCamp, ID.merged, ID.removed].map((id) => places.resolveId(id)),
    names: places.all().map((p) => places.displayName(p)),
  };
}

const layout = 3;

describe(`the SQLite backend, layout ${layout}`, { skip }, () => {
  it("downloads the database on first launch and answers as the NDJSON backend does", async () => {
    const { places, release } = await openFirst(layout);
    assert.equal(places.info.source, "download");
    assert.deepEqual(places.lastUpdate, { status: "updated", dataVersion: dataVersion(1), stored: true });
    const server = fakeServer();
    server.publish(makeRelease());
    const ndjson = await openPlaces({ fetch: server.fetch, manifestUrl: MANIFEST_URL });
    assert.deepEqual(answers(places), answers(ndjson));
    assert.equal(places.get(ID.merged)?.id, ID.kept);
    assert.equal(places.get(ID.removed), undefined);
    assert.equal(release.layout, layout);
  });

  it("opens the stored copy at once on the next launch, with no network", async () => {
    const { server, folder } = await openFirst(layout);
    server.setOffline(true);
    const places = await reopen(folder, server, { update: false });
    assert.deepEqual(server.requests, []);
    assert.equal(places.info.source, "storage");
    assert.equal(places.size, 8);
    assert.equal((await places.update()).reason, "network");
    assert.equal(places.size, 8);
  });

  it("applies a changeset when the manifest offers a path, downloading nothing else", async () => {
    const { server, release, host, places, folder } = await openFirst(layout);
    const next = publish(server, makeSqliteRelease({ n: 2, layout, places: release2Places(), from: [release] }));
    const result = await places.update();
    assert.deepEqual(result, { status: "updated", dataVersion: dataVersion(2), stored: true });
    assert.deepEqual(server.requests, [MANIFEST_URL, next.changesetUrls[0]]);
    assert.deepEqual(host.log.applied, [1]);
    assert.equal(places.size, 9);
    assert.equal(places.get(ID.namedCamp)?.name, "Wattle Flat Camping Area");
    assert.equal(places.info.source, "download");
    assert.equal(places.near(-35, 149, { radiusKm: 1 }).length, 2);

    server.setOffline(true);
    const reopened = await reopen(folder, server, { update: false });
    assert.equal(reopened.dataVersion, dataVersion(2));
    assert.equal(reopened.get("ocdb_01J00000000000000000000010")?.name, "New Camp");
  });

  it("follows a path of several changesets, preferring a daily one", async () => {
    const { server, release, host, places } = await openFirst(layout);
    const two = makeSqliteRelease({ n: 2, layout, places: release2Places(), from: [release] });
    const three = publish(server, makeSqliteRelease({ n: 3, layout, places: release2Places().slice(1), from: [two], daily: [release], carry: two }));
    assert.equal((await places.update()).status, "updated");
    assert.deepEqual(server.requests, [MANIFEST_URL, three.changesetUrls[1]]);

    const four = publish(server, makeSqliteRelease({ n: 4, layout, places: release2Places(), from: [three], carry: three }));
    // From 3 there is one file; check a longer path too, from a fresh copy of release 1.
    const fresh = await openFirst(layout);
    // The carried entries point at the files release 3 published.
    publish(fresh.server, three);
    publish(fresh.server, four);
    fresh.server.requests.length = 0;
    assert.equal((await fresh.places.update()).dataVersion, dataVersion(4));
    assert.equal(fresh.server.requests.length, 3); // the manifest, the daily changeset to 3, then 3 to 4
    assert.deepEqual(fresh.host.log.applied, [2]);
    assert.equal(fresh.places.size, 9);
    assert.equal(host.log.applied.length, 1);
  });

  it("downloads the whole database when there is no path", async () => {
    const { server, places } = await openFirst(layout);
    const next = publish(server, makeSqliteRelease({ n: 2, layout, places: release2Places() }));
    const result = await places.update();
    assert.deepEqual(result, { status: "updated", dataVersion: dataVersion(2), stored: true });
    assert.deepEqual(server.requests, [MANIFEST_URL, next.databaseUrl]);
    assert.equal(places.size, 9);
  });

  it("downloads the whole database when the changesets do not apply, and does not try them again", async () => {
    const server = fakeServer();
    const release = publish(server, makeSqliteRelease({ layout }));
    const folder = temporaryFolder();
    const failing = nodeSqliteHost(folder, server.fetch, { failApply: true });
    const places = await openPlaces({ fetch: server.fetch, manifestUrl: MANIFEST_URL, sqlite: failing });
    const next = publish(server, makeSqliteRelease({ n: 2, layout, places: release2Places(), from: [release] }));
    server.damage(next.databaseUrl);
    server.requests.length = 0;
    const first = await places.update();
    assert.equal(first.status, "failed");
    assert.equal(first.reason, "checksum");
    assert.match(first.message ?? "", /changesets did not apply/);
    assert.equal(places.dataVersion, dataVersion(1));
    assert.deepEqual(server.requests, [MANIFEST_URL, next.changesetUrls[0], next.databaseUrl]);

    server.repair(next.databaseUrl);
    server.requests.length = 0;
    const second = await places.update();
    assert.equal(second.status, "updated");
    assert.deepEqual(server.requests, [MANIFEST_URL, next.databaseUrl]);
    assert.equal(places.get(ID.namedCamp)?.name, "Wattle Flat Camping Area");
  });

  it("refuses a layout or format it does not read and keeps the last good copy", async () => {
    const { server, places, folder } = await openFirst(layout);
    publish(server, makeSqliteRelease({ n: 2, layout: 5 }));
    const newLayout = await places.update();
    assert.equal(newLayout.status, "format_unsupported");
    assert.match(newLayout.message ?? "", /layout_version 5/);
    publish(server, makeSqliteRelease({ n: 3, layout, formatVersion: 14 }));
    assert.equal((await places.update()).status, "format_unsupported");
    assert.deepEqual(server.requests, [MANIFEST_URL, MANIFEST_URL]);
    assert.equal(places.dataVersion, dataVersion(1));
    const reopened = await reopen(folder, server, { update: false });
    assert.equal(reopened.dataVersion, dataVersion(1));
  });

  it("keeps the open copy when a download fails its checksum", async () => {
    const { server, release, places } = await openFirst(layout);
    const next = publish(server, makeSqliteRelease({ n: 2, layout, places: release2Places(), from: [release] }));
    server.damage(next.changesetUrls[0]!);
    server.damage(next.databaseUrl);
    const result = await places.update();
    assert.equal(result.status, "failed");
    assert.equal(result.reason, "checksum");
    assert.equal(places.get(ID.namedCamp)?.name, "Wattle Flat Camp");
  });
});

describe("the SQLite backend", { skip }, () => {
  it("opens the bundled database with no network, and the newer of it and the stored copy", async () => {
    const server = fakeServer();
    server.setOffline(true);
    const bundled = makeSqliteRelease({ n: 2, places: release2Places() });
    const folder = temporaryFolder();
    const places = await openPlaces({ fetch: server.fetch, manifestUrl: MANIFEST_URL, sqlite: nodeSqliteHost(folder, server.fetch, { bundled }), update: false });
    assert.equal(places.info.source, "bundled");
    assert.equal(places.size, 9);

    // The next launch opens the copy it made, without copying again.
    const again = await openPlaces({ fetch: server.fetch, manifestUrl: MANIFEST_URL, sqlite: nodeSqliteHost(folder, server.fetch, { bundled }), update: false });
    assert.equal(again.info.source, "storage");
    assert.equal(readdirSync(folder).filter((f) => f.endsWith(".db")).length, 1);

    // An older bundled copy does not replace a newer stored one; a newer one does.
    const older = makeSqliteRelease({ n: 1 });
    assert.equal((await openPlaces({ fetch: server.fetch, manifestUrl: MANIFEST_URL, sqlite: nodeSqliteHost(folder, server.fetch, { bundled: older }), update: false })).dataVersion, dataVersion(2));
    const newer = makeSqliteRelease({ n: 3 });
    const updated = await openPlaces({ fetch: server.fetch, manifestUrl: MANIFEST_URL, sqlite: nodeSqliteHost(folder, server.fetch, { bundled: newer }), update: false });
    assert.equal(updated.dataVersion, dataVersion(3));
    assert.equal(updated.info.source, "bundled");
    assert.equal(readdirSync(folder).filter((f) => f.endsWith(".db")).length, 1);
  });

  it("throws OpenError when there is no copy and no network", async () => {
    const server = fakeServer();
    server.setOffline(true);
    await assert.rejects(openPlaces({ fetch: server.fetch, manifestUrl: MANIFEST_URL, sqlite: nodeSqliteHost(temporaryFolder(), server.fetch) }), (error: unknown) => error instanceof OpenError && error.reason === "network");
  });

  it("keeps the new release open but says it was not stored when the pointer cannot be written", async () => {
    const { server, places, folder } = await openFirst(3);
    publish(server, makeSqliteRelease({ n: 2, places: release2Places() }));
    const failing = await openPlaces({ fetch: server.fetch, manifestUrl: MANIFEST_URL, sqlite: nodeSqliteHost(folder, server.fetch, { failPointer: true }), update: false });
    const result = await failing.update();
    assert.equal(result.status, "updated");
    assert.equal(result.stored, false);
    assert.equal(failing.size, 9);
    server.setOffline(true);
    assert.equal((await reopen(folder, server, { update: false })).dataVersion, dataVersion(1));
    assert.equal(places.dataVersion, dataVersion(1));
  });

  it("stores a release that could not be stored on a later check, without another download", async () => {
    const { server, folder } = await openFirst(3);
    let full = true;
    const host = nodeSqliteHost(folder, server.fetch, { failPointer: () => full });
    const places = await openPlaces({ fetch: server.fetch, manifestUrl: MANIFEST_URL, sqlite: host, update: false });
    const databases = () => readdirSync(folder).filter((name) => name.endsWith(".db"));
    publish(server, makeSqliteRelease({ n: 2, places: release2Places() }));
    assert.equal((await places.update()).stored, false);
    publish(server, makeSqliteRelease({ n: 3 }));
    assert.equal((await places.update()).stored, false);
    // The file the pointer names and the open one: not release 2's, which nothing names.
    assert.equal(databases().length, 2);
    assert.equal((await places.update()).status, "up_to_date");
    host.log.downloads.length = 0;
    full = false;
    assert.equal((await places.update()).status, "up_to_date");
    assert.deepEqual(host.log.downloads, []);
    assert.equal(databases().length, 1);
    server.setOffline(true);
    assert.equal((await reopen(folder, server, { update: false })).dataVersion, dataVersion(3));
  });

  it("keeps the file the pointer names when writing the pointer failed after it took effect", async () => {
    const { server, folder } = await openFirst(3);
    const host = nodeSqliteHost(folder, server.fetch);
    const write = host.write;
    let full = false;
    host.write = async (key, bytes) => {
      if (key !== "database.json") return write(key, bytes);
      if (!full) await write(key, bytes);
      throw new Error("the write failed");
    };
    const places = await openPlaces({ fetch: server.fetch, manifestUrl: MANIFEST_URL, sqlite: host, update: false });
    publish(server, makeSqliteRelease({ n: 2, places: release2Places() }));
    assert.equal((await places.update()).stored, false);
    full = true;
    publish(server, makeSqliteRelease({ n: 3 }));
    assert.equal((await places.update()).stored, false);
    server.setOffline(true);
    assert.equal((await reopen(folder, server, { update: false })).dataVersion, dataVersion(2));
  });

  for (const writes of [true, false]) {
    it(`keeps a stored release whose pointer cannot be read for now, when it ${writes ? "can" : "cannot"} be written`, async () => {
      const server = fakeServer();
      const folder = temporaryFolder();
      const bundled = makeSqliteRelease();
      publish(server, makeSqliteRelease({ n: 3 }));
      await reopen(folder, server, { update: false });
      const host = nodeSqliteHost(folder, server.fetch, { bundled, failPointer: !writes });
      const read = host.read;
      let locked = true;
      host.read = async (key) => {
        if (locked && key === "database.json") throw new Error("not permitted");
        return read(key);
      };
      const open = (sqlite: typeof host) => openPlaces({ fetch: server.fetch, manifestUrl: MANIFEST_URL, sqlite, update: false });
      const places = await open(host);
      assert.equal(places.dataVersion, dataVersion(1));
      // Readable again: a stale manifest does not take the stored release's place either.
      locked = false;
      publish(server, makeSqliteRelease({ n: 2 }));
      assert.equal((await places.update()).status, "older_release");
      server.setOffline(true);
      assert.equal((await open(nodeSqliteHost(folder, server.fetch, { bundled }))).dataVersion, dataVersion(3));
    });
  }

  it("keeps only the open database while none can be named", async () => {
    const server = fakeServer();
    const folder = temporaryFolder();
    publish(server, makeSqliteRelease());
    const places = await openPlaces({ fetch: server.fetch, manifestUrl: MANIFEST_URL, sqlite: nodeSqliteHost(folder, server.fetch, { failPointer: true }), update: false });
    for (const n of [2, 3]) {
      publish(server, makeSqliteRelease({ n }));
      assert.equal((await places.update()).stored, false);
    }
    assert.equal(readdirSync(folder).filter((name) => name.endsWith(".db")).length, 1);
  });

  it("stores a bundled copy that could not be named on a later check", async () => {
    const { server, folder } = await openFirst(3);
    const bundled = publish(server, makeSqliteRelease({ n: 2, places: release2Places() }));
    let full = true;
    const places = await openPlaces({ fetch: server.fetch, manifestUrl: MANIFEST_URL, sqlite: nodeSqliteHost(folder, server.fetch, { bundled, failPointer: () => full }), update: false });
    assert.equal(places.dataVersion, dataVersion(2));
    full = false;
    assert.equal((await places.update()).status, "up_to_date");
    server.setOffline(true);
    assert.equal((await reopen(folder, server, { update: false })).dataVersion, dataVersion(2));
  });

  it("notes a check only when the manifest was fetched and the app did not stop it", async () => {
    const { server, folder, host } = await openFirst(3);
    const checked = () => (JSON.parse(readFileSync(join(folder, "last-check.json"), "utf8")) as { checked_at: number }).checked_at;
    writeFileSync(join(folder, "last-check.json"), JSON.stringify({ checked_at: 0 }));
    server.setOffline(true);
    const places = await reopen(folder, server, { update: false });
    assert.equal((await places.update()).reason, "network");
    assert.equal(checked(), 0);
    server.setOffline(false);
    const stop = new AbortController();
    const stopping: typeof server.fetch = async (url, init) => {
      const res = await server.fetch(url, init);
      stop.abort();
      return res;
    };
    publish(server, makeSqliteRelease({ n: 2, places: release2Places() }));
    const stopped = await openPlaces({ fetch: stopping, manifestUrl: MANIFEST_URL, sqlite: host, update: false });
    assert.equal((await stopped.update({ signal: stop.signal })).status, "failed");
    assert.equal(checked(), 0);
    assert.equal((await stopped.update()).status, "updated");
    assert.notEqual(checked(), 0);
  });

  it("tidies files a stopped run left behind", async () => {
    const { server, folder } = await openFirst(3);
    for (const name of ["ocdb-old.db", "ocdb-old.db-journal", "download-database.gz", "changeset-0.gz", "notes.txt"]) await writeFile(join(folder, name), "x");
    await reopen(folder, server, { update: false });
    const left = readdirSync(folder).sort();
    assert.ok(left.includes("notes.txt"));
    assert.deepEqual(left.filter((f) => f.startsWith("ocdb-") || f.startsWith("download-") || f.startsWith("changeset-")).length, 1);
  });

  it("tidies before it downloads when there is no copy", async () => {
    const folder = temporaryFolder();
    const server = fakeServer();
    for (const name of ["ocdb-left.db", "download-ocdb-left.db.gz"]) await writeFile(join(folder, name), "x");
    await assert.rejects(openPlaces({ fetch: server.fetch, manifestUrl: MANIFEST_URL, sqlite: nodeSqliteHost(folder, server.fetch) }), { reason: "network" });
    assert.deepEqual(readdirSync(folder), []);
  });

  it("answers a full disk as storage, and tries the changesets again", async () => {
    const { server, folder, release } = await openFirst(3);
    const next = publish(server, makeSqliteRelease({ n: 2, places: release2Places(), from: [release] }));
    const host = nodeSqliteHost(folder, server.fetch);
    const { gunzip, applyChangesets } = host;
    const places = await openPlaces({ fetch: server.fetch, manifestUrl: MANIFEST_URL, sqlite: host, update: false });
    host.gunzip = async () => {
      throw new Error("ENOSPC: no space left on device, write");
    };
    assert.equal((await places.update()).reason, "storage");
    host.gunzip = gunzip;
    host.applyChangesets = async () => {
      throw new Error("database or disk is full");
    };
    assert.equal((await places.update()).reason, "storage");
    host.applyChangesets = applyChangesets;
    server.requests.length = 0;
    assert.equal((await places.update()).status, "updated");
    assert.deepEqual(server.requests, [MANIFEST_URL, next.changesetUrls[0]]);
  });

  it("never moves back to an older release, and keeps a newer bundled copy", async () => {
    const server = fakeServer();
    const two = publish(server, makeSqliteRelease({ n: 2, places: release2Places() }));
    const folder = temporaryFolder();
    const places = await openPlaces({ fetch: server.fetch, manifestUrl: MANIFEST_URL, sqlite: nodeSqliteHost(folder, server.fetch) });
    // A stale, replayed or re-pointed "latest" manifest names release 1, with a changeset back to it.
    publish(server, makeSqliteRelease({ n: 1, from: [two] }));
    server.requests.length = 0;
    assert.deepEqual(await places.update(), { status: "older_release", dataVersion: dataVersion(2) });
    assert.deepEqual(server.requests, [MANIFEST_URL]);
    assert.equal(places.size, 9);
    assert.equal((await reopen(folder, server, { update: false })).dataVersion, dataVersion(2));

    // The bundled copy is newer than the latest release: it stays, and its file is not deleted.
    const bundledFolder = temporaryFolder();
    const bundled = makeSqliteRelease({ n: 3 });
    const fromBundle = await openPlaces({ fetch: server.fetch, manifestUrl: MANIFEST_URL, sqlite: nodeSqliteHost(bundledFolder, server.fetch, { bundled }), update: false });
    server.requests.length = 0;
    assert.deepEqual(await fromBundle.update(), { status: "older_release", dataVersion: dataVersion(3) });
    assert.deepEqual(server.requests, [MANIFEST_URL]);
    assert.equal(fromBundle.size, 8);
    assert.equal((await reopen(bundledFolder, server, { update: false })).dataVersion, dataVersion(3));
  });

  it("does not download a whole database again when it did not hold the manifest's release, until the manifest changes", async () => {
    const { server, folder, places } = await openFirst(3);
    // The database holds release 2, the manifest names release 3.
    const wrong = publish(server, makeSqliteRelease({ n: 2, places: release2Places(), edit: (m) => (m.data_version = dataVersion(3)) }));
    const first = await places.update();
    assert.equal(first.status, "failed");
    assert.equal(first.reason, "parse");
    assert.deepEqual(server.requests, [MANIFEST_URL, wrong.databaseUrl]);

    server.requests.length = 0;
    const second = await places.update();
    assert.equal(second.status, "failed");
    assert.equal(second.reason, "parse");
    assert.match(second.message ?? "", /not downloaded again until the manifest changes/);
    assert.deepEqual(server.requests, [MANIFEST_URL]);

    // After a restart too.
    server.requests.length = 0;
    const restarted = await reopen(folder, server, { update: false });
    assert.equal((await restarted.update()).status, "failed");
    assert.deepEqual(server.requests, [MANIFEST_URL]);

    // A new manifest is tried.
    const fixed = publish(server, makeSqliteRelease({ n: 4, places: release2Places() }));
    server.requests.length = 0;
    assert.deepEqual(await restarted.update(), { status: "updated", dataVersion: dataVersion(4), stored: true });
    assert.deepEqual(server.requests, [MANIFEST_URL, fixed.databaseUrl]);
  });

  it("downloads the whole database again after a download that stopped short", async () => {
    const { server, places } = await openFirst(3);
    const next = publish(server, makeSqliteRelease({ n: 2, places: release2Places() }));
    const full = next.files.get(next.databaseUrl)!;
    server.serve(next.databaseUrl, full.slice(0, 100));
    const first = await places.update();
    assert.equal(first.reason, "checksum");
    server.serve(next.databaseUrl, full);
    server.requests.length = 0;
    assert.equal((await places.update()).status, "updated");
    assert.deepEqual(server.requests, [MANIFEST_URL, next.databaseUrl]);
  });

  it("answers format_unsupported for a database whose release row is of a format or layout it does not read, and does not download it again", async () => {
    for (const edits of [
      { formatVersion: 14, edit: (m: Record<string, any>) => (m.format_version = 13) },
      { layout: 5, edit: (m: Record<string, any>) => (m.layout_version = 3) },
    ]) {
      const { server, places } = await openFirst(3);
      const next = publish(server, makeSqliteRelease({ n: 2, ...edits }));
      const result = await places.update();
      assert.equal(result.status, "format_unsupported", JSON.stringify(result));
      assert.equal(result.dataVersion, dataVersion(1));
      assert.deepEqual(server.requests, [MANIFEST_URL, next.databaseUrl]);
      server.requests.length = 0;
      assert.equal((await places.update()).status, "format_unsupported");
      assert.deepEqual(server.requests, [MANIFEST_URL]);
      assert.equal(places.size, 8);
    }
  });

  it("tries the stored database again when it does not open, and never deletes it for an older bundled copy", async () => {
    const server = fakeServer();
    publish(server, makeSqliteRelease({ n: 2, places: release2Places() }));
    const folder = temporaryFolder();
    await openPlaces({ fetch: server.fetch, manifestUrl: MANIFEST_URL, sqlite: nodeSqliteHost(folder, server.fetch) });
    server.setOffline(true);
    const bundled = makeSqliteRelease({ n: 1 });
    const stored = JSON.parse(readFileSync(join(folder, "database.json"), "utf8")).file as string;

    // Locked once: the second try opens it.
    let fails = 1;
    const once = await openPlaces({ fetch: server.fetch, manifestUrl: MANIFEST_URL, sqlite: nodeSqliteHost(folder, server.fetch, { bundled, failOpen: (file) => file === stored && fails-- > 0 }), update: false });
    assert.equal(once.dataVersion, dataVersion(2));
    assert.equal(once.info.source, "storage");

    // Locked every time: the bundled copy opens, but the newer stored file stays, and stays named.
    const locked = await openPlaces({ fetch: server.fetch, manifestUrl: MANIFEST_URL, sqlite: nodeSqliteHost(folder, server.fetch, { bundled, failOpen: (file) => file === stored }), update: false });
    assert.equal(locked.dataVersion, dataVersion(1));
    assert.ok(readdirSync(folder).includes(stored));
    assert.equal(JSON.parse(readFileSync(join(folder, "database.json"), "utf8")).file, stored);

    const later = await openPlaces({ fetch: server.fetch, manifestUrl: MANIFEST_URL, sqlite: nodeSqliteHost(folder, server.fetch, { bundled }), update: false });
    assert.equal(later.dataVersion, dataVersion(2));
    assert.equal(later.info.source, "storage");
  });

  it("copies the bundled database once when the stored file is not a database or holds no release row", async () => {
    const corruptions: Record<string, (path: string) => void> = {
      "8 KB of 0x07": (path) => writeFileSync(path, new Uint8Array(8192).fill(7)),
      "an empty release table": (path) => {
        const db = new sqlite!.DatabaseSync(path);
        db.exec("CREATE TABLE release (id INTEGER PRIMARY KEY, data_version TEXT, release TEXT, generated TEXT, format_version INTEGER, format_minor INTEGER, layout_version INTEGER, licence TEXT, attribution TEXT)");
        db.close();
      },
      "no release table": (path) => {
        const db = new sqlite!.DatabaseSync(path);
        db.exec("CREATE TABLE other (id INTEGER)");
        db.close();
      },
    };
    for (const [name, corrupt] of Object.entries(corruptions)) {
      const server = fakeServer();
      server.setOffline(true);
      const folder = temporaryFolder();
      corrupt(join(folder, "ocdb-bad.db"));
      writeFileSync(join(folder, "database.json"), JSON.stringify({ file: "ocdb-bad.db" }));
      const bundled = makeSqliteRelease({ n: 1 });
      let copies = 0;
      const sources: string[] = [];
      for (let launch = 0; launch < 3; launch++) {
        const host = nodeSqliteHost(folder, server.fetch, { bundled });
        const copyTo = host.bundled!.copyTo;
        host.bundled!.copyTo = async (file) => {
          copies++;
          await copyTo(file);
        };
        const places = await openPlaces({ fetch: server.fetch, manifestUrl: MANIFEST_URL, sqlite: host, update: false });
        assert.equal(places.dataVersion, dataVersion(1), name);
        sources.push(places.info.source);
      }
      assert.equal(copies, 1, name);
      assert.deepEqual(sources, ["bundled", "storage", "storage"], name);
      assert.ok(!readdirSync(folder).includes("ocdb-bad.db"), name);
    }
  });

  it("keeps a newer stored file that does not open named when an update offers nothing newer", async () => {
    for (const { bundledN, manifestN, status } of [
      { bundledN: 1, manifestN: 1, status: "up_to_date" },
      { bundledN: 3, manifestN: 1, status: "older_release" },
    ]) {
      const server = fakeServer();
      publish(server, makeSqliteRelease({ n: 4, places: release2Places() }));
      const folder = temporaryFolder();
      await openPlaces({ fetch: server.fetch, manifestUrl: MANIFEST_URL, sqlite: nodeSqliteHost(folder, server.fetch) });
      const stored = JSON.parse(readFileSync(join(folder, "database.json"), "utf8")).file as string;
      // A stale manifest, older than the stored copy.
      publish(server, makeSqliteRelease({ n: manifestN }));
      const bundled = makeSqliteRelease({ n: bundledN });
      const locked = await openPlaces({ fetch: server.fetch, manifestUrl: MANIFEST_URL, sqlite: nodeSqliteHost(folder, server.fetch, { bundled, failOpen: (file) => file === stored }), update: false });
      assert.equal(locked.info.source, "bundled");
      assert.equal((await locked.update()).status, status);
      assert.equal(JSON.parse(readFileSync(join(folder, "database.json"), "utf8")).file, stored, status);
      assert.ok(readdirSync(folder).includes(stored), status);

      server.setOffline(true);
      const later = await openPlaces({ fetch: server.fetch, manifestUrl: MANIFEST_URL, sqlite: nodeSqliteHost(folder, server.fetch, { bundled }), update: false });
      assert.equal(later.info.source, "storage", status);
      assert.equal(later.dataVersion, dataVersion(4), status);
    }
  });

  it("does not take a stale manifest newer than the bundled copy but older than a stored file that does not open", async () => {
    const server = fakeServer();
    publish(server, makeSqliteRelease({ n: 4, places: release2Places() }));
    const folder = temporaryFolder();
    await openPlaces({ fetch: server.fetch, manifestUrl: MANIFEST_URL, sqlite: nodeSqliteHost(folder, server.fetch) });
    const stored = JSON.parse(readFileSync(join(folder, "database.json"), "utf8")).file as string;
    publish(server, makeSqliteRelease({ n: 2 }));
    const bundled = makeSqliteRelease({ n: 1 });
    const locked = await openPlaces({ fetch: server.fetch, manifestUrl: MANIFEST_URL, sqlite: nodeSqliteHost(folder, server.fetch, { bundled, failOpen: (file) => file === stored }), update: false });
    assert.equal(locked.info.source, "bundled");
    assert.equal((await locked.update()).status, "older_release");
    assert.equal(JSON.parse(readFileSync(join(folder, "database.json"), "utf8")).file, stored);

    server.setOffline(true);
    const later = await openPlaces({ fetch: server.fetch, manifestUrl: MANIFEST_URL, sqlite: nodeSqliteHost(folder, server.fetch, { bundled }), update: false });
    assert.equal(later.info.source, "storage");
    assert.equal(later.dataVersion, dataVersion(4));
  });

  it("downloads the manifest's release when a stored file does not open and there is no bundled copy, even if it is not newer", async () => {
    const server = fakeServer();
    publish(server, makeSqliteRelease({ n: 2, places: release2Places() }));
    const folder = temporaryFolder();
    await openPlaces({ fetch: server.fetch, manifestUrl: MANIFEST_URL, sqlite: nodeSqliteHost(folder, server.fetch) });
    const stored = JSON.parse(readFileSync(join(folder, "database.json"), "utf8")).file as string;
    publish(server, makeSqliteRelease({ n: 1 }));
    const places = await openPlaces({ fetch: server.fetch, manifestUrl: MANIFEST_URL, sqlite: nodeSqliteHost(folder, server.fetch, { failOpen: (file) => file === stored }) });
    assert.equal(places.info.source, "download");
    assert.equal(places.dataVersion, dataVersion(1));
  });

  it("lets a stored file that does not open go once an update moves to a newer release", async () => {
    const server = fakeServer();
    publish(server, makeSqliteRelease({ n: 2, places: release2Places() }));
    const folder = temporaryFolder();
    await openPlaces({ fetch: server.fetch, manifestUrl: MANIFEST_URL, sqlite: nodeSqliteHost(folder, server.fetch) });
    const stored = JSON.parse(readFileSync(join(folder, "database.json"), "utf8")).file as string;
    publish(server, makeSqliteRelease({ n: 3 }));
    const bundled = makeSqliteRelease({ n: 1 });
    const locked = await openPlaces({ fetch: server.fetch, manifestUrl: MANIFEST_URL, sqlite: nodeSqliteHost(folder, server.fetch, { bundled, failOpen: (file) => file === stored }), update: false });
    assert.equal((await locked.update()).status, "updated");
    const named = JSON.parse(readFileSync(join(folder, "database.json"), "utf8")).file as string;
    assert.notEqual(named, stored);

    server.setOffline(true);
    const later = await openPlaces({ fetch: server.fetch, manifestUrl: MANIFEST_URL, sqlite: nodeSqliteHost(folder, server.fetch, { bundled }), update: false });
    assert.equal(later.info.source, "storage");
    assert.equal(later.dataVersion, dataVersion(3));
    assert.ok(!readdirSync(folder).includes(stored));
  });

  it("keeps the stored file the pointer names when the pointer to a newer bundled copy cannot be written", async () => {
    const { server, folder } = await openFirst(3);
    server.setOffline(true);
    const bundled = makeSqliteRelease({ n: 2, places: release2Places() });
    const failing = await openPlaces({ fetch: server.fetch, manifestUrl: MANIFEST_URL, sqlite: nodeSqliteHost(folder, server.fetch, { bundled, failPointer: true }), update: false });
    assert.equal(failing.dataVersion, dataVersion(2));
    assert.equal(failing.info.source, "bundled");
    const stored = JSON.parse(readFileSync(join(folder, "database.json"), "utf8")).file as string;
    assert.ok(readdirSync(folder).includes(stored));
    const reopened = await reopen(folder, server, { update: false });
    assert.equal(reopened.dataVersion, dataVersion(1));
    assert.equal(reopened.info.source, "storage");
  });

  it("refuses a release whose database is layout 4 and keeps the last good copy", async () => {
    // Layout 4 was planned and dropped: this package must not take a database that says it is.
    assert.deepEqual(SUPPORTED_LAYOUT_VERSIONS, [3]);
    const { server, folder, places } = await openFirst(3);
    const next = publish(server, makeSqliteRelease({ n: 2, layout: 4, places: release2Places(), edit: (m) => (m.layout_version = 3) }));
    const result = await places.update();
    assert.equal(result.status, "format_unsupported", JSON.stringify(result));
    assert.match(result.message ?? "", /layout_version 4/);
    assert.deepEqual(server.requests, [MANIFEST_URL, next.databaseUrl]);
    assert.equal(places.dataVersion, dataVersion(1));
    assert.equal(places.size, 8);
    assert.equal(places.get(ID.namedCamp)?.name, "Wattle Flat Camp");

    // A manifest that says layout 4 is refused before anything is downloaded.
    publish(server, makeSqliteRelease({ n: 3, layout: 4, places: release2Places() }));
    server.requests.length = 0;
    const refused = await places.update();
    assert.equal(refused.status, "format_unsupported");
    assert.match(refused.message ?? "", /layout_version 4/);
    assert.deepEqual(server.requests, [MANIFEST_URL]);
    const reopened = await reopen(folder, server, { update: false });
    assert.equal(reopened.dataVersion, dataVersion(1));
  });

  it("downloads a database again after an upgrade that reads the layout it was refused for", async () => {
    const { server, folder, places } = await openFirst(3);
    const next = publish(server, makeSqliteRelease({ n: 2, layout: 5, edit: (m) => (m.layout_version = 3) }));
    assert.equal((await places.update()).status, "format_unsupported");
    const layouts = SUPPORTED_LAYOUT_VERSIONS as number[];
    layouts.push(5);
    try {
      server.requests.length = 0;
      const upgraded = await reopen(folder, server, { update: false });
      assert.deepEqual(await upgraded.update(), { status: "updated", dataVersion: dataVersion(2), stored: true });
      assert.deepEqual(server.requests, [MANIFEST_URL, next.databaseUrl]);
    } finally {
      layouts.splice(layouts.indexOf(5), 1);
    }
  });

  it("keeps a stored copy whose release time cannot be read rather than take an older bundled one", async () => {
    const server = fakeServer();
    publish(server, makeSqliteRelease({ n: 2, places: release2Places(), dataVersion: "unreadable-release", generated: "not a time" }));
    const folder = temporaryFolder();
    await openPlaces({ fetch: server.fetch, manifestUrl: MANIFEST_URL, sqlite: nodeSqliteHost(folder, server.fetch) });
    const stored = JSON.parse(readFileSync(join(folder, "database.json"), "utf8")).file as string;
    server.setOffline(true);
    const places = await openPlaces({ fetch: server.fetch, manifestUrl: MANIFEST_URL, sqlite: nodeSqliteHost(folder, server.fetch, { bundled: makeSqliteRelease({ n: 1 }) }), update: false });
    assert.equal(places.dataVersion, "unreadable-release");
    assert.equal(places.info.source, "storage");
    assert.deepEqual(readdirSync(folder).filter((f) => f.endsWith(".db")), [stored]);

    // An unreadable bundled time does not replace a readable stored copy either.
    const other = temporaryFolder();
    publish(server, makeSqliteRelease({ n: 2, places: release2Places() }));
    server.setOffline(false);
    await openPlaces({ fetch: server.fetch, manifestUrl: MANIFEST_URL, sqlite: nodeSqliteHost(other, server.fetch) });
    server.setOffline(true);
    const bundled = makeSqliteRelease({ n: 3, dataVersion: "unreadable-bundle", generated: "not a time" });
    const kept = await openPlaces({ fetch: server.fetch, manifestUrl: MANIFEST_URL, sqlite: nodeSqliteHost(other, server.fetch, { bundled }), update: false });
    assert.equal(kept.dataVersion, dataVersion(2));
    assert.equal(kept.info.source, "storage");
  });

  it("ignores a release time more than a day ahead, so it never refuses a later update", async () => {
    const server = fakeServer();
    publish(server, makeSqliteRelease({ n: 9, dataVersion: "20991201T000000Z-0000009", generated: "2099-12-01T00:00:00Z" }));
    const places = await openPlaces({ fetch: server.fetch, manifestUrl: MANIFEST_URL, sqlite: nodeSqliteHost(temporaryFolder(), server.fetch) });
    const next = publish(server, makeSqliteRelease({ n: 2, places: release2Places() }));
    server.requests.length = 0;
    assert.deepEqual(await places.update(), { status: "updated", dataVersion: dataVersion(2), stored: true });
    assert.deepEqual(server.requests, [MANIFEST_URL, next.databaseUrl]);
    assert.equal(places.size, 9);
  });

  it("never fetches a changeset from outside the release downloads the database is in", async () => {
    const outside = [
      "https://elsewhere.example.net/releases/data-20261202T000000Z/changeset.bin.gz",
      "https://example.org/other/data-20261202T000000Z/changeset.bin.gz",
      "https://example.org/releases/data-20261202T000000Z/../../other/changeset.bin.gz",
      "https://example.org/releases/%2E%2E/other/changeset.bin.gz",
    ];
    for (const url of outside) {
      const { server, release, places, host } = await openFirst(3);
      const next = makeSqliteRelease({ n: 2, places: release2Places(), from: [release] });
      server.serve(url, next.files.get(next.changesetUrls[0]!)!);
      next.manifest.changesets[0].url = url;
      next.manifestBytes = new TextEncoder().encode(JSON.stringify(next.manifest));
      publish(server, next);
      assert.equal((await places.update()).status, "updated", url);
      assert.deepEqual(server.requests, [MANIFEST_URL, next.databaseUrl], url);
      assert.deepEqual(host.log.applied, [], url);
    }
  });

  it("downloads the whole database when a changeset is damaged, and tries changesets again after it", async () => {
    for (const isGzip of [true, false]) {
      const { server, release, folder, places } = await openFirst(layout);
      const plain = new TextEncoder().encode("plain");
      const next = makeSqliteRelease({
        layout,
        n: 2,
        places: release2Places(),
        from: [release],
        edit: (manifest) => {
          if (!isGzip) Object.assign((manifest.changesets as object[])[0]!, { bytes: 5, sha256: createHash("sha256").update(plain).digest("hex") });
        },
      });
      if (!isGzip) next.files.set(next.changesetUrls[0]!, plain);
      publish(server, next);
      if (isGzip) server.damage(next.changesetUrls[0]!);
      const result = await places.update();
      assert.equal(result.status, "updated");
      assert.match(result.message ?? "", /so the whole database was downloaded/);
      assert.deepEqual(server.requests, [MANIFEST_URL, next.changesetUrls[0], next.databaseUrl]);
      assert.equal(places.size, 9);
      assert.ok(!readdirSync(folder).some((name) => name === "apply-failed.txt" || name.startsWith("changeset-")));
    }
  });

  it("takes changesets only when the manifest gives their sizes and they unpack to at most 64 MB", async () => {
    for (const [unpacked, taken] of [
      [64 * 1024 * 1024, true],
      [64 * 1024 * 1024 + 1, false],
      [undefined, false],
    ] as const) {
      const { server, release, host, places } = await openFirst(layout);
      const edit = (manifest: Record<string, any>) => {
        manifest.database.unpacked_bytes = 1024 ** 3;
        manifest.changesets[0].unpacked_bytes = unpacked;
      };
      publish(server, makeSqliteRelease({ layout, n: 2, places: release2Places(), from: [release], edit }));
      assert.equal((await places.update()).status, "updated");
      assert.equal(host.log.applied.length, taken ? 1 : 0);
    }
  });

  /** Release 1 with places enough to fill many pages, its stored copy damaged in the middle, where opening does not look. */
  async function damagedCopy() {
    const many = Array.from({ length: 400 }, (_, i) => ({ ...fixturePlaces()[0]!, id: `ocdb_01J0000000000000000000${String(i).padStart(4, "0")}` }));
    const server = fakeServer();
    const release = publish(server, makeSqliteRelease({ layout, places: many }));
    const folder = temporaryFolder();
    const launch = (options: { bundled?: SqliteRelease; update?: boolean } = {}) =>
      openPlaces({ fetch: server.fetch, manifestUrl: MANIFEST_URL, sqlite: nodeSqliteHost(folder, server.fetch, options.bundled ? { bundled: options.bundled } : {}), update: options.update ?? false });
    await launch();
    const file = join(folder, JSON.parse(readFileSync(join(folder, "database.json"), "utf8")).file);
    const bytes = readFileSync(file);
    const middle = Math.floor(bytes.length / 2 / 4096) * 4096;
    bytes.fill(0, middle, middle + 80 * 1024);
    writeFileSync(file, bytes);
    server.requests.length = 0;
    return { server, release, folder, launch, many };
  }

  it("downloads again a copy a read found damaged", async () => {
    const { server, release, folder, launch } = await damagedCopy();
    const places = await launch();
    assert.throws(() => places.all());
    assert.deepEqual(await places.update(), { status: "updated", dataVersion: dataVersion(1), stored: true });
    assert.deepEqual(server.requests, [MANIFEST_URL, release.databaseUrl]);
    assert.equal(places.all().length, 400);
    assert.equal((await places.update()).status, "up_to_date");
    assert.ok(!readdirSync(folder).includes("damaged.txt"));
    assert.equal(readdirSync(folder).filter((name) => name.endsWith(".db")).length, 1);
  });

  it("replaces a copy found damaged on the next launch, from the app with no network or by a check within the hour", async () => {
    const offline = await damagedCopy();
    const first = await offline.launch();
    assert.throws(() => first.search("camp"));
    await waitFor(() => assert.ok(readdirSync(offline.folder).includes("damaged.txt")));
    offline.server.setOffline(true);
    const bundled = await offline.launch({ bundled: offline.release });
    assert.equal(bundled.info.source, "bundled");
    assert.equal(bundled.all().length, 400);

    const online = await damagedCopy();
    const second = await online.launch();
    assert.throws(() => second.all());
    await waitFor(() => assert.ok(readdirSync(online.folder).includes("damaged.txt")));
    const places = await online.launch({ update: true });
    await waitFor(() => assert.equal(places.lastUpdate?.status, "updated"));
    assert.equal(places.all().length, 400);
    assert.ok(!readdirSync(online.folder).includes("damaged.txt"));
  });

  it("never carries damage no read has found into the next release", async () => {
    const { server, release, launch, many } = await damagedCopy();
    const next = publish(server, makeSqliteRelease({ layout, n: 2, places: many, from: [release] }));
    const places = await launch();
    assert.equal((await places.update()).status, "updated");
    assert.deepEqual(server.requests, [MANIFEST_URL, next.changesetUrls[0], next.databaseUrl]);
    assert.equal(places.all().length, 400);
  });

  it("tries once at launch to replace a damaged copy, then checks as often as usual", async () => {
    const { server, folder, launch } = await damagedCopy();
    const first = await launch();
    assert.throws(() => first.all());
    await waitFor(() => assert.ok(readdirSync(folder).includes("damaged.txt")));
    for (const [tries, expected] of [
      [1, 1],
      [2, 0],
    ] as const) {
      const host = nodeSqliteHost(folder, server.fetch);
      host.gunzip = async () => {
        throw new Error("ENOSPC: no space left on device");
      };
      const places = await openPlaces({ fetch: server.fetch, manifestUrl: MANIFEST_URL, sqlite: host });
      if (expected) await waitFor(() => assert.equal(places.lastUpdate?.reason, "storage"));
      await new Promise((done) => setTimeout(done, 20));
      assert.equal(host.log.downloads.length, expected, `launch ${tries}`);
      assert.throws(() => places.all());
    }
    const places = await launch();
    assert.equal((await places.update()).status, "updated");
    assert.equal(places.all().length, 400);
    assert.ok(!readdirSync(folder).includes("damaged.txt"));
  });

  it("keeps the stored copy when the whole database or the bundled one is damaged", async () => {
    const { release, folder, launch, many } = await damagedCopy();
    const wrong = { ...release, databasePath: join(temporaryFolder(), "damaged.sqlite") };
    copyFileSync(join(folder, JSON.parse(readFileSync(join(folder, "database.json"), "utf8")).file), wrong.databasePath);
    const first = await launch();
    assert.throws(() => first.all());
    await waitFor(() => assert.ok(readdirSync(folder).includes("damaged.txt")));
    assert.equal((await launch({ bundled: wrong })).info.source, "storage");

    // Release 2 as published is damaged, and is what its manifest describes.
    const next = makeSqliteRelease({ layout, n: 2, places: many });
    const bytes = readFileSync(next.databasePath);
    const middle = Math.floor(bytes.length / 2 / 4096) * 4096;
    const gz = new Uint8Array(gzipSync(bytes.fill(0, middle, middle + 80 * 1024)));
    Object.assign(next.manifest.database, { bytes: gz.length, sha256: createHash("sha256").update(gz).digest("hex") });
    next.manifestBytes = new TextEncoder().encode(JSON.stringify(next.manifest));
    next.files.set(next.databaseUrl, gz);
    const good = await openFirst(layout);
    publish(good.server, next);
    for (const requests of [[MANIFEST_URL, next.databaseUrl], [MANIFEST_URL]]) {
      good.server.requests.length = 0;
      const result = await good.places.update();
      assert.equal(result.reason, "parse");
      assert.deepEqual(good.server.requests, requests);
      assert.equal(good.places.size, 8);
    }
    assert.equal(readdirSync(good.folder).filter((name) => name.endsWith(".db")).length, 1);
  });

  it("downloads once, not at each launch, when a damaged copy's replacement cannot be named", async () => {
    const { server, release, folder, launch } = await damagedCopy();
    const first = await launch();
    assert.throws(() => first.all());
    await waitFor(() => assert.ok(readdirSync(folder).includes("damaged.txt")));
    server.requests.length = 0;
    for (let i = 0; i < 3; i++) {
      const host = nodeSqliteHost(folder, server.fetch, { failPointer: true });
      const places = await openPlaces({ fetch: server.fetch, manifestUrl: MANIFEST_URL, sqlite: host });
      if (i === 0) await waitFor(() => assert.equal(places.lastUpdate?.stored, false));
      await new Promise((done) => setTimeout(done, 20));
    }
    assert.deepEqual(server.requests, [MANIFEST_URL, release.databaseUrl]);
  });

  it("downloads again what was damaged on this device when there is no sound copy", async () => {
    const release = makeSqliteRelease({ layout, n: 1 });
    const server = fakeServer();
    publish(server, release);
    const folder = temporaryFolder();
    const host = nodeSqliteHost(folder, server.fetch);
    host.quickCheck = async () => "*** in database main ***";
    const open = (sqlite: typeof host) => openPlaces({ fetch: server.fetch, manifestUrl: MANIFEST_URL, sqlite, update: false });
    await assert.rejects(open(host), /damaged/);
    assert.equal((await open(nodeSqliteHost(folder, server.fetch))).size, 8);
  });

  it("does not take one record that is not JSON for a damaged copy", async () => {
    const { server, folder } = await openFirst(layout);
    const file = join(folder, JSON.parse(readFileSync(join(folder, "database.json"), "utf8")).file);
    const db = new sqlite!.DatabaseSync(file);
    db.prepare("UPDATE places SET record = '{' WHERE id = ?").run(ID.namedCamp);
    db.close();
    const places = await reopen(folder, server, { update: false });
    assert.throws(() => places.get(ID.namedCamp));
    places.search("caravan");
    assert.equal((await places.update()).status, "up_to_date");
  });

  it("stops reading a database whose rows are out of order", async () => {
    const { server, folder } = await openFirst(layout);
    const host = nodeSqliteHost(folder, server.fetch);
    const open = host.open;
    host.open = async (file) => {
      const conn = await open(file);
      return { ...conn, all: (sql, params) => (sql.includes("WHERE id > ?") ? [{ id: "b", kind: "x" }, { id: "a", kind: "x" }] : conn.all(sql, params)) };
    };
    const places = await openPlaces({ fetch: server.fetch, manifestUrl: MANIFEST_URL, sqlite: host, update: false });
    assert.throws(() => places.search("camp"), /out of order/);
  });

  it("opens only what is on the device when told not to download", async () => {
    const server = fakeServer();
    const release = publish(server, makeSqliteRelease({ layout }));
    const folder = temporaryFolder();
    const launch = (bundled?: SqliteRelease) =>
      openPlaces({ fetch: server.fetch, manifestUrl: MANIFEST_URL, sqlite: nodeSqliteHost(folder, server.fetch, bundled ? { bundled } : {}), update: false, downloadWhenMissing: false });
    await assert.rejects(launch(), (error) => error instanceof OpenError && error.reason === "no_copy");
    assert.equal((await launch(release)).info.source, "bundled");
    const places = await launch();
    assert.equal(places.info.source, "storage");
    assert.deepEqual(server.requests, []);
    assert.equal((await places.update()).status, "up_to_date");
  });

  it("waits a day after a check that ran out of room", async () => {
    const { server, folder } = await openFirst(layout);
    const host = nodeSqliteHost(folder, server.fetch);
    host.gunzip = async () => {
      throw new Error("ENOSPC: no space left on device");
    };
    const full = await openPlaces({ fetch: server.fetch, manifestUrl: MANIFEST_URL, sqlite: host, update: false });
    publish(server, makeSqliteRelease({ layout, n: 2 }));
    assert.equal((await full.update()).reason, "storage");
    const noted = join(folder, "last-check.json");
    assert.equal(JSON.parse(readFileSync(noted, "utf8")).full, true);
    for (const [hours, checks] of [
      [23, false],
      [25, true],
    ] as const) {
      writeFileSync(noted, JSON.stringify({ checked_at: Date.now() - hours * 3_600_000, full: true }));
      server.requests.length = 0;
      const places = await reopen(folder, server);
      if (checks) await waitFor(() => assert.equal(places.lastUpdate?.status, "updated"));
      else assert.deepEqual(server.requests, []);
    }
    assert.equal(JSON.parse(readFileSync(noted, "utf8")).full, undefined);
  });

  it("refuses a manifest url that is not https", async () => {
    const server = fakeServer();
    await assert.rejects(openPlaces({ fetch: server.fetch, manifestUrl: "http://example.org/manifest.json", sqlite: nodeSqliteHost(temporaryFolder(), server.fetch) }), TypeError);
    assert.deepEqual(server.requests, []);
  });

  it("refuses storage, bundled, gunzip and sha256 alongside sqlite", async () => {
    const server = fakeServer();
    await assert.rejects(openPlaces({ sqlite: nodeSqliteHost(temporaryFolder(), server.fetch), gunzip: (b) => b }), TypeError);
  });

  it("finds the same places near any point as the NDJSON backend, across longitude 180 and near the poles", async () => {
    // Places scattered over the globe, thicker near the poles and longitude 180, from a fixed seed.
    let seed = 7;
    const random = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
    const template = fixturePlaces()[0]!;
    const scattered = Array.from({ length: 400 }, (_, i) => {
      const lat = i % 4 === 0 ? 85 + random() * 5 : i % 4 === 1 ? -90 + random() * 5 : -90 + random() * 180;
      const lon = i % 3 === 0 ? 179 + random() * 2 - (random() < 0.5 ? 360 : 0) : -180 + random() * 360;
      return { ...template, id: `ocdb_01J${String(i).padStart(23, "0")}`, location: { lat, lon: Math.max(-180, Math.min(180, lon)) } };
    });
    scattered.push({ ...template, id: "ocdb_01J0000000000000000000east", location: { lat: -16.5, lon: 180 } });
    scattered.push({ ...template, id: "ocdb_01J0000000000000000000west", location: { lat: -16.5, lon: -180 } });
    scattered.push({ ...template, id: "ocdb_01J00000000000000000000pole", location: { lat: 90, lon: 0 } });
    const server = fakeServer();
    server.publish(makeRelease({ places: scattered }));
    const ndjson = await openPlaces({ fetch: server.fetch, manifestUrl: MANIFEST_URL });
    const sqlServer = fakeServer();
    publish(sqlServer, makeSqliteRelease({ layout, places: scattered }));
    const db = await openPlaces({ fetch: sqlServer.fetch, manifestUrl: MANIFEST_URL, sqlite: nodeSqliteHost(temporaryFolder(), sqlServer.fetch) });
    const points: Array<[number, number, number]> = [
      [-16.5, 179.99, 5],
      [-16.5, -179.99, 5],
      [90, 0, 300],
      [-90, 45, 500],
      [89.9, 179.9, 50],
      [0, 0, 20000],
    ];
    for (let i = 0; i < 60; i++) points.push([-90 + random() * 180, -180 + random() * 360, [10, 200, 1500, 6000][i % 4]!]);
    for (const [lat, lon, radiusKm] of points) {
      const want = ndjson.near(lat, lon, { radiusKm, limit: 1000 }).map((n) => n.place.id);
      const got = db.near(lat, lon, { radiusKm, limit: 1000 }).map((n) => n.place.id);
      assert.deepEqual(got, want, `${radiusKm} km of ${lat}, ${lon}`);
    }
    assert.deepEqual(
      db.near(-16.5, 179.99, { radiusKm: 5 }).map((n) => n.place.id).sort(),
      ["ocdb_01J0000000000000000000east", "ocdb_01J0000000000000000000west"],
    );
  });
});
