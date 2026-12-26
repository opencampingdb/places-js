import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { openPlaces, type AlongOptions, type Places, type Point, type SearchOptions } from "../src/index.js";
import { ID, MANIFEST_URL, fakeServer, fixturePlaces, makeRelease } from "./helpers.js";
import { makeSqliteRelease, nodeSqliteHost, publish, removeTemporaryFolders, sqlite, temporaryFolder } from "./sqlite-helpers.js";

after(removeTemporaryFolders);

type Records = Record<string, unknown>[];
// The cases are the same in the Swift and Kotlin packages.
const fixture = (name: string) => JSON.parse(readFileSync(new URL(`../../test/fixtures/${name}`, import.meta.url), "utf8"));
const searches = fixture("search.json") as { places: Records; cases: Array<SearchOptions & { text: string; ids: string[] }> };
/** The answers were found by trying points all along each route. */
const routes = fixture("along.json") as {
  places: Records;
  routes: Record<string, Point[]>;
  cases: Array<AlongOptions & { route: string; found: Array<{ id: string; distanceKm: number; alongKm: number }> }>;
};

async function openNdjson(records?: Records) {
  const server = fakeServer();
  server.publish(makeRelease(records ? { places: records } : {}));
  const places = await openPlaces({ fetch: server.fetch, manifestUrl: MANIFEST_URL });
  return { places, next: (n: number, changed: Records) => void server.publish(makeRelease({ n, places: changed })) };
}

async function openSqlite(records?: Records) {
  const server = fakeServer();
  publish(server, makeSqliteRelease(records ? { places: records } : {}));
  const places = await openPlaces({ fetch: server.fetch, manifestUrl: MANIFEST_URL, sqlite: nodeSqliteHost(temporaryFolder(), server.fetch) });
  return { places, next: (n: number, changed: Records) => void publish(server, makeSqliteRelease({ n, places: changed })) };
}

const ids = (found: ReturnType<Places["search"]>) => found.map(({ place }) => place.id);

for (const [backend, open, skip] of [
  ["NDJSON", openNdjson, false],
  ["SQLite", openSqlite, sqlite ? false : "node:sqlite is not in this Node"],
] as const) {
  describe(`search and along, ${backend}`, { skip }, () => {
    it("finds and ranks places by name", async () => {
      const { places } = await open(searches.places);
      assert.ok(searches.cases.length > 30);
      for (const { text, ids: wanted, ...options } of searches.cases) {
        const found = places.search(text, options);
        assert.deepEqual(ids(found), wanted, `${text} ${JSON.stringify(options)}`);
        assert.ok(found.every((one) => (one.distanceKm === undefined) === (options.near === undefined)));
      }
    });

    it("reads a sigma that ends its word as a sigma", async () => {
      const { places } = await open(fixturePlaces().map((place) => (place.id === ID.namedCamp ? { ...place, name: "ΦΩΣ Camp" } : place)));
      for (const text of ["φως", "φωσ", "ΦΩΣ", "ΦΩΣ camp"]) assert.deepEqual(ids(places.search(text)), [ID.namedCamp], text);
    });

    it("searches the release that is open", async () => {
      const { places, next } = await open();
      assert.deepEqual(ids(places.search("wattle")), [ID.namedCamp]);
      next(2, fixturePlaces().map((place) => (place.id === ID.namedCamp ? { ...place, name: "Banksia Flat Camp" } : place)));
      assert.equal((await places.update()).status, "updated");
      assert.deepEqual(places.search("wattle"), []);
      assert.deepEqual(ids(places.search("banksia")), [ID.namedCamp]);
    });

    it("sorts names by code point, and the same names by id", async () => {
      const [first] = fixturePlaces();
      // The first is two UTF-16 units, which sort before the one of \ufa0e.
      const names = ["Camp \u{10428}", "Camp \ufa0e", "Camp B", "Camp B"];
      const { places } = await open(names.map((name, i) => ({ ...first, id: `ocdb_01J0000000000000000000020${9 - i}`, name })).reverse());
      assert.deepEqual(ids(places.search("camp")).map((id) => id.slice(-1)), ["6", "7", "8", "9"]);
    });

    it("ignores fields of a location it does not know", async () => {
      const [first] = fixturePlaces();
      const { places } = await open([{ ...first, location: { ...(first!.location as object), id: "x", kind: "centroid" } }]);
      assert.deepEqual(ids(places.search("camp", { kinds: [first!.kind as string] })), [first!.id]);
    });

    it("refuses a search from a point not on the Earth", async () => {
      const { places } = await open();
      assert.throws(() => places.search("camp", { near: { lat: 91, lon: 0 } }), RangeError);
      assert.throws(() => places.search("camp", { near: { lat: 0, lon: Number.NaN } }), RangeError);
      assert.throws(() => places.search("camp", { limit: -1 }), RangeError);
      assert.throws(() => places.search("camp", { limit: 1.5 }), RangeError);
    });

    it("finds places in the order a route passes them", async () => {
      const { places } = await open(routes.places);
      assert.ok(routes.cases.length > 20);
      for (const { route, found: wanted, ...options } of routes.cases) {
        const found = places.along(routes.routes[route]!, options);
        const what = `${route} ${JSON.stringify(options)}`;
        assert.deepEqual(found.map(({ place }) => place.id), wanted.map(({ id }) => id), what);
        for (const [i, one] of found.entries()) {
          assert.ok(Math.abs(one.distanceKm - wanted[i]!.distanceKm) < 0.002, `${what} ${one.place.id}`);
          // Past a place nearest to a long straight, the point beside it is known less closely than the distance.
          assert.ok(Math.abs(one.alongKm - wanted[i]!.alongKm) < 0.02, `${what} ${one.place.id}`);
        }
      }
    });

    it("refuses what is not a route", async () => {
      const { places } = await open();
      const here = { lat: -30, lon: 150 };
      assert.deepEqual(places.along([here], { fromKm: 1 }), []);
      for (const route of [[], [here, { lat: -30, lon: 181 }], [here, { lat: Number.NaN, lon: 150 }], new Array<Point>(2)]) assert.throws(() => places.along(route), RangeError);
      for (const options of [{ withinKm: -1 }, { withinKm: Infinity }, { fromKm: Number.NaN }, { fromKm: -1 }, { limit: -1 }, { limit: 0.5 }]) {
        assert.throws(() => places.along([here], options), RangeError);
      }
    });
  });
}

describe("damaged records, SQLite", { skip: sqlite ? false : "node:sqlite is not in this Node" }, () => {
  const damage = {
    "is cut short": "record = '{'",
    "is bytes": "record = CAST(record AS BLOB)",
    "is not an object": "record = '5'",
    "is null in JSON": "record = 'null'",
    "has no id": "record = '{}'",
  };
  for (const [what, change] of Object.entries(damage)) {
    it(`passes over a record that ${what}`, async () => {
      const server = fakeServer();
      publish(server, makeSqliteRelease());
      const folder = temporaryFolder();
      const places = await openPlaces({ fetch: server.fetch, manifestUrl: MANIFEST_URL, sqlite: nodeSqliteHost(folder, server.fetch) });
      const { location } = places.get(ID.namedCamp)!;
      const { file } = JSON.parse(readFileSync(join(folder, "database.json"), "utf8")) as { file: string };
      const db = new sqlite!.DatabaseSync(join(folder, file));
      db.exec(`UPDATE places SET ${change} WHERE id = '${ID.namedCamp}'`);
      db.close();
      const all = { radiusKm: 1000, limit: 7 };
      const near = places.near(location.lat, location.lon, all).map(({ place }) => place.id);
      assert.ok(near.length > 0 && !near.includes(ID.namedCamp));
      // The next one takes its place.
      assert.deepEqual(places.near(location.lat, location.lon, { ...all, limit: 1 }).map(({ place }) => place.id), near.slice(0, 1));
      assert.deepEqual(places.along([location], { withinKm: 1000, limit: 1 }).map(({ place }) => place.id), near.slice(0, 1));
      const found = ids(places.search("camp"));
      assert.ok(found.length > 0 && !found.includes(ID.namedCamp));
      assert.equal(places.search("camp", { limit: 1 }).length, 1);
    });
  }

  it("searches when a column holds what it should not", async () => {
    const server = fakeServer();
    publish(server, makeSqliteRelease());
    const folder = temporaryFolder();
    const places = await openPlaces({ fetch: server.fetch, manifestUrl: MANIFEST_URL, sqlite: nodeSqliteHost(folder, server.fetch) });
    const { file } = JSON.parse(readFileSync(join(folder, "database.json"), "utf8")) as { file: string };
    const db = new sqlite!.DatabaseSync(join(folder, file));
    db.exec(`UPDATE places SET kind = CAST(kind AS BLOB) WHERE id = '${ID.namedCamp}'; UPDATE places SET lat = 'north' WHERE id = '${ID.labelled}'`);
    db.close();
    const found = places.search("camp", { near: { lat: -35, lon: 149 } });
    assert.ok(found.length > 0 && found.every(({ place, distanceKm }) => place.id !== ID.namedCamp && Number.isFinite(distanceKm)));
  });
});
