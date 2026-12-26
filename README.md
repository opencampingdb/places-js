# @opencampingdb/places

> **This package is now part of [`@opencampingdb/ocdb-js`](https://github.com/opencampingdb/ocdb-js#readme), as `@opencampingdb/ocdb-js/places`.** The calls are the same and only the import names change: see [Moving from the two packages](https://github.com/opencampingdb/ocdb-js/blob/main/docs/moving.md). This package keeps working, and 0.4.3 is its last planned version.

Read [Open Camping DB](https://github.com/opencampingdb/data) releases in Node, browsers and React Native. The package downloads the latest release, checks it against the manifest's SHA-256, keeps a copy, updates it only when a new release is out, and answers the common questions a Connecting app (an app that reads Open Camping DB releases) asks: what is near this point, what is this place, what do I call it, and what attribution do I show.

TypeScript types are included. The package has no runtime dependencies.

## Which backend to use

A release comes two ways, and the package reads either through the same `openPlaces` and `Places` calls:

| Platform | Backend | Why |
| --- | --- | --- |
| iOS and Android (Expo) | SQLite: `sqlite: expoSqliteDatabase(...)` from `@opencampingdb/places/expo-sqlite` | Opens the release's database (`ocdb.sqlite.gz`) at once, with no unpacking or parsing, and answers each call with SQL. Updates apply the release's changesets, usually a few kilobytes. See [SQLite on iOS and Android](#sqlite-on-ios-and-android). |
| Node | NDJSON, with `nodeFileStorage` | Reads `places.ndjson.gz` into memory: quick in Node, and nothing to install. |
| Browsers | NDJSON, with your own storage | The same, through your own server (see [In a browser](#in-a-browser)). |

The NDJSON backend also works in React Native, but there it unpacks and parses the whole release in JavaScript on every launch, which takes many seconds under Hermes. Use the SQLite backend on phones.

## Install

```sh
npm install @opencampingdb/places
```

Node 20 or later, a current browser, or React Native (see [Which backend to use](#which-backend-to-use)).

## Quickstart

```ts
import { openPlaces } from "@opencampingdb/places";
import { nodeFileStorage } from "@opencampingdb/places/node";

const places = await openPlaces({ storage: nodeFileStorage("./ocdb") });
for (const { place, distanceKm } of places.near(-33.87, 151.21, { radiusKm: 30, groups: ["overnight"], limit: 5 })) {
  console.log(places.displayName(place).text, `${distanceKm.toFixed(1)} km`);
}
console.log(places.attribution);
await places.update(); // later, for example once a day
```

## Releases come from GitHub: cache and bundle

Releases are published on GitHub only, at `https://github.com/opencampingdb/data/releases`. If GitHub is down or the phone is offline, a Connecting app that relies on downloading at launch shows nothing. So:

- Pass a `storage`, so the release is kept between runs and an update failure never empties the app.
- Ship a copy of a release inside your app and pass it as `bundled`, so the first launch works with no network.
- Check for updates at most once an hour; once a day is plenty. `openPlaces` keeps to the hour by itself (a day when the disk is full), and `update()` checks whenever you call it.
- With a stored or bundled copy, `openPlaces` opens it at once and checks for a newer release afterwards, so a slow or missing network never holds up the app. It waits for the network only when there is no copy at all.

## Attribution

Every screen that shows Open Camping DB data, including a map, a list or a place page, must show this line where people can see it without looking for it, for example in the map corner or at the foot of a place page:

```
© OpenStreetMap contributors, Open Camping DB. Addresses: G-NAF and suburb boundaries © Geoscape Australia
```

`places.attribution` (or the `ATTRIBUTION` constant) gives the line, and `ATTRIBUTION_LINKS` the two pages it should link to. The data is under the ODbL 1.0. See [Attribution](https://github.com/opencampingdb/data/blob/main/docs/connecting/attribution.md) for where to show it and [Licences](https://github.com/opencampingdb/data/blob/main/docs/connecting/licence.md) for what the licence asks of an app.

## API

### `openPlaces(options?): Promise<Places>`

Opens the newest copy it has, the one in `storage` or the `bundled` one, whichever is newer (the stored one when either's time cannot be read), and answers at once. It then checks GitHub for a newer release without making you wait, swaps the new release in when it has been checked and stored, and calls `onUpdate`. With no copy at all it downloads the latest release and waits for it, and throws `OpenError` (with a `reason`) if it cannot.

| Option | Default | |
| --- | --- | --- |
| `storage` | `memoryStorage()` | Where the release is kept between runs. See [Storage](#storage). |
| `bundled` | none | A release shipped with the app: `{ manifest, places, merged }`, the bytes of `manifest.json`, `places.ndjson.gz` and `merged.ndjson.gz`, or a function that loads them. |
| `update` | `true` | Whether opening also checks for a newer release when there is already a copy. The check runs after `openPlaces` answers, at most once an hour (`CHECK_INTERVAL_MS`), or a day after one that found the disk full or could not store its release. With `false`, nothing is fetched unless there is no copy at all, and you call `update()` when you choose. |
| `downloadWhenMissing` | `true` | Whether opening downloads the latest release when there is no copy at all. With `false` it throws an `OpenError` whose `reason` is `no_copy` instead. With `update` `false` too, it makes no request. |
| `onUpdate` | none | Called with the `UpdateResult` each time a check finishes, the one opening starts included. When `status` is `updated`, the same `Places` now answers from the new release: show it again. |
| `fetch` | `globalThis.fetch` | Must follow redirects. |
| `gunzip` | `DecompressionStream` | Pass one where the runtime has none, as in React Native. |
| `sha256` | `crypto.subtle`, else plain JavaScript | A SHA-256 digest that takes the bytes and gives the 32 digest bytes. Pass a native one in React Native: see below. |
| `manifestUrl` | the latest release's manifest | Must be https: anything else throws a `TypeError`. |
| `rewriteUrl` | none | Changes each data file's url before it is fetched, for example to go through your own server. The manifest's own url for the file is checked first. |
| `sqlite` | none | Read the release's SQLite database through this host instead of its NDJSON files: see [SQLite on iOS and Android](#sqlite-on-ios-and-android). `storage`, `bundled`, `gunzip` and `sha256` are not used with it. |

Every file is checked against the manifest's `bytes` and `sha256` before it is used, from a download, from storage and from the bundled copy. A data file or changeset is fetched only from the release downloads the manifest's places file or database is in: its url must be https, on the same host, under that url's path less its last two parts (on GitHub, `https://github.com/<owner>/<repo>/releases/download/`), with no `..` or `%2e`. A manifest whose other data file is elsewhere fails with `manifest`, and a changeset elsewhere is ignored. This check stops a single stray entry in a manifest. Trust in the manifest as a whole rests on its own https url. A release whose `format_version` is newer than the package reads (`SUPPORTED_FORMAT_VERSION`, 13) is refused and the last good copy stays open. Fields, facts, kinds and manifest entries the package does not know are kept as they came and otherwise ignored.

### `Places`

| | |
| --- | --- |
| `update({ signal }?)` | Fetches the manifest and, only when it names a newer release than the open one, downloads, checks, stores and opens it. With the SQLite backend, when a read has found the open database damaged, it downloads that release again too. Never throws. Answers `{ status, dataVersion, reason?, stored?, message? }`, where `status` is `up_to_date`, `updated`, `older_release`, `format_unsupported` or `failed`, and `reason` is `network`, `manifest`, `checksum`, `gunzip`, `parse` or `storage` (with the SQLite backend, a file the update wrote could not be read back or copied). `network` covers a request that failed and a server that answered other than 2xx, such as 404: for a request made with `fetch`, `message` names the HTTP status (`<url>: HTTP 404`). In every case but `updated` the open release stays as it was. `older_release` means the manifest names a release made before the open one (a stale or re-pointed manifest, or an app whose bundled copy is newer than the latest release): nothing is downloaded, so the app never moves back. A release's time is the commit time its `data_version` starts with (`<yyyymmdd>T<hhmmss>Z-<short sha>`), else its `generated` time. A time that cannot be read, or that is more than a day ahead of the device's clock, is never taken as older or newer: it never refuses an update, and never passes over a stored copy for a bundled one. `stored: false` means the new release is open but could not be stored, for example on a full disk: the next check that finds it still the latest tries to store it again, without another download. Calls made while one runs share it, including its `signal`; the check `openPlaces` starts has none, so a call made while it runs cannot stop it. |
| `lastUpdate` | The result of the last finished check, including the download `openPlaces` waited for and the check it started, or `null` before one finishes. |
| `get(id)` | The place with this id. A merged id leads to the place it was merged into. `undefined` when the id was removed. |
| `resolveId(id)` | The id a stored id points at now (itself, or the place it was merged into), or `undefined`. Use it to move a saved favourite or note. |
| `near(lat, lon, { radiusKm, kinds, groups, limit }?)` | Places within `radiusKm` (default 25) of a point, nearest first, as `{ place, distanceKm }`, at most `limit` (default 50). |
| `search(text, { near, kinds, groups, limit }?)` | Places by name, best match first, as `{ place, distanceKm? }`, at most `limit` (default 20). See [Searching by name](#searching-by-name). |
| `along(route, { withinKm, fromKm, kinds, groups, limit }?)` | Places near a route, in the order the route passes them, as `{ place, distanceKm, alongKm }`, at most `limit` (default 100). See [Places along a route](#places-along-a-route). |
| `displayName(place)` | `{ text, from }`: the place's name (`from: "name"`), else its Label (`"label"`), else its kind's label (`"kind"`). |
| `all()` | Every place. |
| `size`, `dataVersion`, `info` | The open release: its `data_version`, format, release tag, when it was made and where the copy came from (`download`, `storage` or `bundled`). |
| `attribution` | The attribution line. |

About half of all places have no name. A place to stay without one may have a Label, a description such as "Campground by Black Bobs Creek". Show a Label as a description, never as the place's name, and never send it back in a report as a name.

`displayName`, `kindLabel` and `KINDS` are also exported on their own. The `Place` and `Facts` types are generated from the release schema. Every fact is optional: a missing fact means not known, never no.

### Searching by name

```ts
for (const { place, distanceKm } of places.search("lake epp", { near: { lat: -36.76, lon: 144.28 } })) {
  console.log(places.displayName(place).text, distanceKm);
}
```

- Every word must start a word of the place's name, Label, kind, suburb, nearest town or state, in any order: `dump point broome` works. Capitals, accents and punctuation do not matter, "Mt" finds "Mount" and "BIG4" finds "Big 4".
- The whole name comes first, then names that start with the text, names with every word, Labels, and the rest. Within each, the nearest to `near` comes first; without it they are sorted by name.
- The first search of each release reads the words of every place into memory, some 40 MB, which holds up the JavaScript thread for up to a second in Node and longer on a phone. So make it when a short wait does no harm, for example by calling `places.search("a", { limit: 1 })` as the search screen opens. Later searches take tens of milliseconds in Node.

### Places along a route

```ts
const stops = places.along(route, { withinKm: 5, groups: ["overnight"], limit: 20 });
const ahead = places.along(route, { withinKm: 5, groups: ["overnight"], limit: 20, fromKm: 140 }); // 140 km into the trip
```

- `route` is its points in travel order, as `{ lat, lon }`, such as a route service's decoded polyline. Between two points it is taken to run straight. One point is a route too.
- `distanceKm` is how far the place is from the nearest point of the route, in a straight line, and `alongKm` how far along the route that point is. Each place is given once, at the point nearest to it.
- `fromKm` leaves out the route before it, for how far the person has come. A place beside that point is then nearest to the point itself. To show more places, raise `limit` rather than `fromKm`.
- A point that is not on the Earth, or a route with none, throws a `RangeError`.
- The call takes longer the more points the route has and the wider `withinKm` is. In Node, 50,000 points take half a second within 5 km and 5 seconds within 100 km, or under a second with `groups: ["overnight"]`. A phone is slower.

### Storage

A storage keeps a few files by name: `read(key)`, `write(key, bytes)` and `remove(key)`. New files are written before the manifest, and the old files go only after it, so a run that stops half way leaves the last good copy.

- `memoryStorage()` from `@opencampingdb/places`: keeps nothing between runs.
- `nodeFileStorage(directory)` from `@opencampingdb/places/node`: a folder on disk.
- `expoFileStorage({ directory?, folder? })` from `@opencampingdb/places/expo`: a folder in the app's document directory, through expo-file-system. The system never clears the document directory, but iOS backs it up; pass `directory: Paths.cache` to keep the data out of backups, at the cost of the system clearing it when space runs low.

Write your own for any other place, such as IndexedDB in a browser. Open one `Places` per storage at a time.

### React Native and Expo, NDJSON

On phones, prefer [SQLite](#sqlite-on-ios-and-android). To read the NDJSON files instead, install expo-file-system (Expo SDK 58) for the Expo storage. It is an optional peer dependency and only `@opencampingdb/places/expo` loads it.

```sh
npx expo install expo-file-system
```

React Native has no `DecompressionStream`, so pass a `gunzip`. Any function from gzip bytes to bytes works, for example `gunzipSync` from [fflate](https://github.com/101arrowz/fflate):

```ts
import { gunzipSync } from "fflate";
import { openPlaces } from "@opencampingdb/places";
import { expoFileStorage } from "@opencampingdb/places/expo";

const places = await openPlaces({ storage: expoFileStorage(), gunzip: gunzipSync });
```

React Native has no `crypto.subtle` either, and checking a full release in plain JavaScript takes seconds under Hermes. Pass a native digest as `sha256`, for example expo-crypto's (`npx expo install expo-crypto`):

```ts
import { CryptoDigestAlgorithm, digest } from "expo-crypto";

const places = await openPlaces({
  storage: expoFileStorage(),
  gunzip: gunzipSync,
  sha256: (bytes) => digest(CryptoDigestAlgorithm.SHA256, bytes),
  onUpdate: (result) => {
    if (result.status === "updated") showPlacesAgain();
  },
});
```

[`examples/expo`](examples/expo) is a small working app on the SQLite backend: places near you, a place page with the attribution, offline use, and one report through the feedback SDK.

### SQLite on iOS and Android

Install the Expo modules (Expo SDK 58) and fflate:

```sh
npx expo install expo-sqlite expo-file-system expo-asset
npm install fflate
```

```ts
import { Gunzip } from "fflate";
import { openPlaces } from "@opencampingdb/places";
import { expoSqliteDatabase } from "@opencampingdb/places/expo-sqlite";

const places = await openPlaces({
  sqlite: expoSqliteDatabase({
    gunzip: Gunzip,
    bundled: { manifest: require("./assets/ocdb/manifest.json"), database: require("./assets/ocdb/ocdb.db") },
  }),
  onUpdate: (result) => {
    if (result.status === "updated") showPlacesAgain();
  },
});
```

- **Ship a copy.** `bundled` is the release's `manifest.json` and its `ocdb.sqlite.gz` unpacked, as an asset. The first launch copies it into the app's folder and opens it with no network. It ships inside your app, so it is not checked against a SHA-256 (the manifest has one only for the gzipped file), but its `release` row is: a format or layout the package does not read is refused. [`examples/expo/scripts/bundle-release.mjs`](examples/expo/scripts/bundle-release.mjs) downloads and checks the latest one before a build. Without `bundled`, the first launch downloads the whole database and waits for it.
- **Every later launch** opens the copy in the folder at once and checks for a newer release afterwards, as the NDJSON backend does. A stored database that does not open is tried a second time. When it still does not for a reason that may pass, such as being locked, the bundled copy opens for this launch, but the stored file is kept and stays named, so the next launch tries it again, until an update moves to a release newer than that file. While another copy is open, a manifest that offers nothing newer than the stored file (`database.json` records its release; a pointer from an earlier version that does not holds nothing back) answers `older_release` and is not taken. With no copy open, the manifest's release is downloaded. A stored file that is not a database SQLite can read, or holds no `release` row, is let go at once: the bundled copy is named in its place and the file removed. Tidying never removes the file `database.json` names.
- **Updates.** When the manifest lists a path of changesets from the open release, with sizes that add up to at most 64 MB unpacked, the package downloads and checks each one, copies the open database natively and applies them all to the copy in one transaction on a connection of its own, then checks the whole copy (`PRAGMA quick_check`) and that it holds the manifest's release. Otherwise, or when a changeset is damaged or they do not apply, it downloads the whole database, checks it against the manifest's `bytes` and `sha256`, and unpacks it to a new file. Either way the new file is swapped in only once it checks out: the open database is never written while the app reads it, and stays the last good copy until the new one is named in the folder. So an update needs room for a second copy (about 150 MB) for a moment. A whole database that checks out against the manifest but does not hold its release, or holds one of a format or layout the package does not read, is answered `failed` with `parse` or `format_unsupported`, and is not downloaded again until the manifest changes or an upgrade of the package reads more formats or layouts. A download that stopped short is tried again on the next check.
- **A damaged copy.** When a read finds the database in the folder damaged, it throws, and the next `update()` or launch that checks downloads the whole database again, or the next launch takes the bundled one when it is the same release. The first such launch does not wait for a check to be due. When it cannot replace the copy, later ones check as often as usual. A whole database is checked the same way (`PRAGMA quick_check`) before it replaces a good one.
- **Cookies.** The package asks for none to be kept or sent when it fetches the manifest. expo-file-system has no such setting for downloads: on iOS they use the app's shared cookie store, where GitHub leaves a cookie that lasts a year.
- **Conflicts.** expo-sqlite applies changesets by replacing a row that conflicts rather than stopping, so the package relies on the copy being exactly the release it says, and checks the release afterwards. Treat the database as read only.
- **Native where Expo has it.** Downloads, the SHA-256 check (`File.digest`) and SQLite run natively. Expo has no native gunzip, so `gunzip` (fflate's streaming `Gunzip`) unpacks the database in JavaScript, 256 KB of compressed data at a time between native file reads, so the app keeps running while it works.
- **Layouts.** The package reads database layout 3 (`SUPPORTED_LAYOUT_VERSIONS`), the layout releases use. A release of any other layout, or of a newer `format_version`, is answered `format_unsupported` and the last good copy stays open. `near` reads the `places (lat, lon)` index and finishes with the exact distance.
- **Full-text search.** `search` keeps its words in memory and needs no index in the database. For a full-text search index on the device instead, the data repository's SQLite page has a recipe: [Search on the device](https://github.com/opencampingdb/data/blob/main/docs/connecting/sqlite-and-changesets.md#search-on-the-device).
- `all()` reads and parses every place on its first call, which is slow on a phone. Use `near` and `get`.
- The folder defaults to `opencampingdb-sqlite` in the document directory, which the system never clears but iOS backs up. Pass `directory: Paths.cache` to keep the database out of backups, at the cost of the system clearing it when space runs low (the next launch then copies the bundled database again). Open one `Places` per folder at a time: opening tidies away files another open left behind.

For another platform or SQLite library, write a `SqliteHost`: a folder of files plus `open`, `applyChangesets`, `copy`, `download`, `check`, `gunzip` and `list`, and `quickCheck` where the library can run a query off the app's own thread. `gunzip` is given the most bytes the file may unpack to, and throws past it. `src/expo-sqlite-host.ts` is one, and `test/sqlite-helpers.ts` has one over `node:sqlite`.

### In a browser

GitHub's release download links send no CORS headers, so a web page cannot fetch them directly. Serve the manifest and files from your own server, or through a proxy, and pass `manifestUrl` and `rewriteUrl`.

## Reporting problems

Open an issue on [opencampingdb/places-js](https://github.com/opencampingdb/places-js/issues) for a problem with this package. For a problem with the data itself, such as a damaged release or a checksum that keeps failing, open an issue on [opencampingdb/data](https://github.com/opencampingdb/data/issues). To send what travellers report about a place, use the feedback SDK in [opencampingdb/feedback-engine](https://github.com/opencampingdb/feedback-engine).

## Licence

The package is under the Apache License 2.0. The data it reads is under the ODbL 1.0, with contents under the DbCL 1.0: see the [data repository](https://github.com/opencampingdb/data).
