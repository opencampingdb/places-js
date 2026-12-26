import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ATTRIBUTION, ATTRIBUTION_LINKS, OpenError, displayName, kindLabel, openPlaces, type FetchLike } from "../src/index.js";
import { ID, MANIFEST_URL, dataVersion, fakeServer, fixturePlaces, makeRelease } from "./helpers.js";

/** Great circle distance, for checking near() against a plain search. */
function distanceKm(lat1: number, lon1: number, lat2: number, lon2: number) {
  const rad = Math.PI / 180;
  const a = Math.sin(((lat2 - lat1) * rad) / 2) ** 2 + Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(((lon2 - lon1) * rad) / 2) ** 2;
  return 2 * 6371.0088 * Math.asin(Math.min(1, Math.sqrt(a)));
}

async function openFixture() {
  const server = fakeServer();
  const release = server.publish(makeRelease());
  const places = await openPlaces({ fetch: server.fetch, manifestUrl: MANIFEST_URL });
  return { server, release, places };
}

describe("opening the latest release", () => {
  it("downloads the manifest and the files it names, and reads every place", async () => {
    const { server, release, places } = await openFixture();
    assert.deepEqual(server.requests, [MANIFEST_URL, release.placesUrl, release.mergedUrl]);
    assert.equal(places.size, 8);
    assert.equal(places.dataVersion, dataVersion(1));
    assert.deepEqual(places.info, {
      dataVersion: dataVersion(1),
      formatVersion: 13,
      formatMinor: 5,
      release: "data-20261201T000000Z",
      generated: "2026-12-01T00:00:00Z",
      licence: "ODbL-1.0",
      source: "download",
    });
    assert.equal(places.get(ID.namedCamp)?.name, "Wattle Flat Camp");
  });

  it("keeps fields, facts, kinds and manifest entries it does not know", async () => {
    const { places } = await openFixture();
    const place = places.get(ID.unknownKind);
    assert.ok(place);
    assert.equal(place.kind, "hilltop_hut");
    assert.deepEqual(place.future_field, { anything: 1 });
    assert.equal(place.facts.future_fact, "yes");
    assert.equal(place.fact_sources.future_fact, "a_new_source");
  });

  it("reads a release of an older format or a later minor", async () => {
    for (const edits of [{ formatVersion: 12, formatMinor: 0 }, { formatMinor: 99 }]) {
      const server = fakeServer();
      server.publish(makeRelease(edits));
      const places = await openPlaces({ fetch: server.fetch, manifestUrl: MANIFEST_URL });
      assert.equal(places.size, 8);
    }
  });

  it("throws OpenError when there is no copy and the download fails", async () => {
    const server = fakeServer();
    server.publish(makeRelease());
    server.setOffline(true);
    await assert.rejects(openPlaces({ fetch: server.fetch, manifestUrl: MANIFEST_URL }), (error: unknown) => {
      assert.ok(error instanceof OpenError);
      assert.equal(error.reason, "network");
      return true;
    });
  });

  it("makes no request when told not to download and there is no copy", async () => {
    const server = fakeServer();
    server.publish(makeRelease());
    await assert.rejects(openPlaces({ fetch: server.fetch, manifestUrl: MANIFEST_URL, update: false, downloadWhenMissing: false }), (error: unknown) => {
      assert.ok(error instanceof OpenError);
      assert.equal(error.reason, "no_copy");
      return true;
    });
    assert.deepEqual(server.requests, []);
  });

  it("asks for no cookies in React Native, and elsewhere leaves out a setting some servers refuse", async () => {
    const server = fakeServer();
    server.publish(makeRelease());
    const settings: unknown[] = [];
    const fetch: FetchLike = (url, init) => {
      settings.push(init.credentials);
      return server.fetch(url, init);
    };
    await openPlaces({ fetch, manifestUrl: MANIFEST_URL });
    assert.deepEqual(settings.splice(0), [undefined, undefined, undefined]);
    const before = Object.getOwnPropertyDescriptor(globalThis, "navigator");
    Object.defineProperty(globalThis, "navigator", { value: { product: "ReactNative" }, configurable: true });
    try {
      await openPlaces({ fetch, manifestUrl: MANIFEST_URL });
    } finally {
      if (before) Object.defineProperty(globalThis, "navigator", before);
      else delete (globalThis as { navigator?: unknown }).navigator;
    }
    assert.deepEqual(settings, ["omit", "omit", "omit"]);
  });

  it("throws OpenError for a damaged download, checked against the manifest's SHA-256", async () => {
    const server = fakeServer();
    const release = server.publish(makeRelease());
    server.damage(release.placesUrl);
    await assert.rejects(openPlaces({ fetch: server.fetch, manifestUrl: MANIFEST_URL }), (error: unknown) => {
      assert.ok(error instanceof OpenError);
      assert.equal(error.reason, "checksum");
      return true;
    });
  });

  it("throws OpenError for a file whose size is not the manifest's", async () => {
    const server = fakeServer();
    server.publish(makeRelease({ edit: (m) => ((m.places as { bytes: number }).bytes += 1) }));
    await assert.rejects(openPlaces({ fetch: server.fetch, manifestUrl: MANIFEST_URL }), { name: "OpenError", reason: "checksum" });
  });

  it("refuses a format_version newer than it reads", async () => {
    const server = fakeServer();
    server.publish(makeRelease({ formatVersion: 14 }));
    await assert.rejects(openPlaces({ fetch: server.fetch, manifestUrl: MANIFEST_URL }), { name: "OpenError", reason: "format_unsupported" });
    assert.deepEqual(server.requests, [MANIFEST_URL]);
  });

  it("refuses a data file that is not on https", async () => {
    const server = fakeServer();
    server.publish(makeRelease({ edit: (m) => ((m.places as { url: string }).url = "http://example.org/places.ndjson.gz") }));
    await assert.rejects(openPlaces({ fetch: server.fetch, manifestUrl: MANIFEST_URL }), { name: "OpenError", reason: "manifest" });
  });

  it("refuses a data file outside the release downloads the manifest's files are in", async () => {
    const outside = [
      "https://elsewhere.example.net/releases/data-20261201T000000Z/merged.ndjson.gz",
      "https://example.org/other/data-20261201T000000Z/merged.ndjson.gz",
      "https://example.org/releases/data-20261201T000000Z/../../other/merged.ndjson.gz",
      "https://example.org/releases/%2e%2e/other/merged.ndjson.gz",
      "https://example.org/releases/./x/merged.ndjson.gz",
      "https://user@example.org/releases/data-20261201T000000Z/merged.ndjson.gz",
    ];
    for (const url of outside) {
      const server = fakeServer();
      const release = server.publish(makeRelease({ edit: (m) => ((m.merged as { url: string }).url = url) }));
      server.serve(url, release.mergedGz);
      await assert.rejects(openPlaces({ fetch: server.fetch, manifestUrl: MANIFEST_URL }), { name: "OpenError", reason: "manifest" }, url);
      assert.ok(!server.requests.includes(url), url);
    }
  });

  it("refuses a manifest url that is not https", async () => {
    const server = fakeServer();
    server.publish(makeRelease());
    await assert.rejects(openPlaces({ fetch: server.fetch, manifestUrl: "http://example.org/releases/latest/download/manifest.json" }), TypeError);
    assert.deepEqual(server.requests, []);
  });

  it("fetches files through rewriteUrl", async () => {
    const server = fakeServer();
    const release = server.publish(makeRelease());
    const seen: string[] = [];
    const places = await openPlaces({
      fetch: server.fetch,
      manifestUrl: MANIFEST_URL,
      rewriteUrl: (url) => {
        seen.push(url);
        return url;
      },
    });
    assert.equal(places.size, 8);
    assert.deepEqual(seen, [release.placesUrl, release.mergedUrl]);
  });
});

describe("places by id", () => {
  it("follows a merged id to the place it became", async () => {
    const { places } = await openFixture();
    assert.equal(places.resolveId(ID.merged), ID.kept);
    assert.equal(places.get(ID.merged)?.id, ID.kept);
    assert.equal(places.resolveId(ID.kept), ID.kept);
  });

  it("answers undefined for a removed id", async () => {
    const { places } = await openFixture();
    assert.equal(places.get(ID.removed), undefined);
    assert.equal(places.resolveId(ID.removed), undefined);
  });
});

describe("places near a point", () => {
  it("finds places within the radius, nearest first, with their distance", async () => {
    const { places } = await openFixture();
    const found = places.near(-35.0, 149.0, { radiusKm: 5 });
    assert.deepEqual(
      found.map((f) => f.place.id),
      [ID.namedCamp, ID.labelled, ID.toilet, ID.unknownKind],
    );
    assert.equal(found[0]!.distanceKm, 0);
    assert.ok(Math.abs(found[1]!.distanceKm - 1.43) < 0.02, `labelled place is ${found[1]!.distanceKm} km away`);
  });

  it("filters by kind and by group, and stops at the limit", async () => {
    const { places } = await openFixture();
    assert.deepEqual(
      places.near(-35.0, 149.0, { radiusKm: 30, kinds: ["dump_point", "rest_area"] }).map((f) => f.place.id),
      [ID.kept, ID.dumpPoint],
    );
    assert.deepEqual(
      places.near(-35.0, 149.0, { radiusKm: 100, groups: ["overnight"] }).map((f) => f.place.id),
      [ID.namedCamp, ID.labelled, ID.unknownKind, ID.caravanPark],
    );
    assert.equal(places.near(-35.0, 149.0, { radiusKm: 100, limit: 2 }).length, 2);
  });

  it("defaults to 25 km and leaves out places beyond it", async () => {
    const { places } = await openFixture();
    const ids = places.near(-35.0, 149.0).map((f) => f.place.id);
    assert.ok(ids.includes(ID.dumpPoint));
    assert.ok(!ids.includes(ID.caravanPark));
    assert.ok(!ids.includes(ID.farAway));
  });

  it("finds a place across a cell edge and across the country", async () => {
    const { places } = await openFixture();
    assert.deepEqual(
      places.near(-12.39, 130.81, { radiusKm: 2 }).map((f) => f.place.id),
      [ID.farAway],
    );
    assert.equal(places.near(-25, 140, { radiusKm: 3000 }).length, 8);
  });

  it("finds every place a brute-force search finds, near the poles and across the antimeridian", async () => {
    const records: Record<string, unknown>[] = [];
    let seed = 7;
    const random = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
    for (let i = 0; i < 400; i++) {
      records.push({ ...fixturePlaces()[0]!, id: `ocdb_01J0000000000000000000${String(i).padStart(4, "0")}`, location: { lat: random() * 180 - 90, lon: random() * 360 - 180 } });
    }
    const server = fakeServer();
    server.publish(makeRelease({ places: records }));
    const places = await openPlaces({ fetch: server.fetch, manifestUrl: MANIFEST_URL });
    const queries: Array<[number, number, number]> = [
      [86.4, -134.3, 300],
      [-89.9, 10, 500],
      [0, 179.9, 2000],
      [0, -179.9, 2000],
      [-33.87, 151.21, 4723],
      [60, 0, 5000],
      [-70, 120, 8000],
    ];
    for (let i = 0; i < 200; i++) queries.push([random() * 180 - 90, random() * 360 - 180, random() * 6000]);
    for (const [lat, lon, radiusKm] of queries) {
      const expected = places
        .all()
        .filter((p) => distanceKm(lat, lon, p.location.lat, p.location.lon) <= radiusKm)
        .map((p) => p.id)
        .sort();
      const found = places.near(lat, lon, { radiusKm, limit: 1000 }).map((f) => f.place.id).sort();
      assert.deepEqual(found, expected, `near(${lat}, ${lon}, ${radiusKm})`);
    }
  });

  it("rejects a point that is not on the earth", async () => {
    const { places } = await openFixture();
    assert.throws(() => places.near(91, 0), RangeError);
    assert.throws(() => places.near(0, Number.NaN), RangeError);
    assert.throws(() => places.near(0, 0, { radiusKm: -1 }), RangeError);
  });
});

describe("display names and attribution", () => {
  it("shows the name, else the Label, else the kind", async () => {
    const { places } = await openFixture();
    assert.deepEqual(places.displayName(places.get(ID.namedCamp)!), { text: "Wattle Flat Camp", from: "name" });
    assert.deepEqual(places.displayName(places.get(ID.labelled)!), { text: "Campground by Example Creek", from: "label" });
    assert.deepEqual(displayName(places.get(ID.toilet)!), { text: "Public toilet", from: "kind" });
    assert.deepEqual(displayName(places.get(ID.unknownKind)!), { text: "Hilltop hut", from: "kind" });
    assert.equal(kindLabel("free_camp"), "Free camp");
  });

  it("gives the attribution line and its links", async () => {
    const { places } = await openFixture();
    assert.equal(places.attribution, "© OpenStreetMap contributors, Open Camping DB. Addresses: G-NAF and suburb boundaries © Geoscape Australia");
    assert.equal(ATTRIBUTION, places.attribution);
    assert.deepEqual(ATTRIBUTION_LINKS, ["https://www.openstreetmap.org/copyright", "https://github.com/opencampingdb/data"]);
  });
});
