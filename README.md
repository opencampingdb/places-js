# @opencampingdb/places

Read [Open Camping DB](https://github.com/opencampingdb/data) releases in Node, browsers and React Native. The package downloads the latest release, checks it against the manifest's SHA-256, keeps a copy, updates it only when a new release is out, and answers the common questions a Connecting app (an app that reads Open Camping DB releases) asks: what is near this point, what is this place, what do I call it, and what attribution do I show.

TypeScript types are included. The package has no runtime dependencies.

## Install

```sh
npm install @opencampingdb/places
```

Node 20 or later, a current browser, or React Native (see [React Native and Expo](#react-native-and-expo)).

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
- Check for updates at most once an hour; once a day is plenty. `openPlaces` keeps to the hour by itself, and `update()` checks whenever you call it.
- With a stored or bundled copy, `openPlaces` opens it at once and checks for a newer release afterwards, so a slow or missing network never holds up the app. It waits for the network only when there is no copy at all.

## Attribution

Every screen that shows Open Camping DB data, including a map, a list or a place page, must show this line where people can see it without looking for it, for example in the map corner or at the foot of a place page:

```
© OpenStreetMap contributors, Open Camping DB
```

`places.attribution` (or the `ATTRIBUTION` constant) gives the line, and `ATTRIBUTION_LINKS` the two pages it should link to. The data is under the ODbL 1.0. See [section 5 of the connecting guide](https://github.com/opencampingdb/data/blob/main/CONNECTING.md#5-show-the-attribution) for what the licence asks of an app.

## API

### `openPlaces(options?): Promise<Places>`

Opens the newest copy it has, the one in `storage` or the `bundled` one, whichever is newer, and answers at once. It then checks GitHub for a release with a different `data_version` without making you wait, swaps the new release in when it has been checked and stored, and calls `onUpdate`. With no copy at all it downloads the latest release and waits for it, and throws `OpenError` (with a `reason`) if it cannot.

| Option | Default | |
| --- | --- | --- |
| `storage` | `memoryStorage()` | Where the release is kept between runs. See [Storage](#storage). |
| `bundled` | none | A release shipped with the app: `{ manifest, places, merged }`, the bytes of `manifest.json`, `places.ndjson.gz` and `merged.ndjson.gz`, or a function that loads them. |
| `update` | `true` | Whether opening also checks for a newer release when there is already a copy. The check runs after `openPlaces` answers, at most once an hour (`CHECK_INTERVAL_MS`). With `false`, nothing is fetched unless there is no copy at all, and you call `update()` when you choose. |
| `onUpdate` | none | Called with the `UpdateResult` each time a check finishes, the one opening starts included. When `status` is `updated`, the same `Places` now answers from the new release: show it again. |
| `fetch` | `globalThis.fetch` | Must follow redirects. |
| `gunzip` | `DecompressionStream` | Pass one where the runtime has none, as in React Native. |
| `sha256` | `crypto.subtle`, else plain JavaScript | A SHA-256 digest that takes the bytes and gives the 32 digest bytes. Pass a native one in React Native: see below. |
| `manifestUrl` | the latest release's manifest | |
| `rewriteUrl` | none | Changes each data file's url before it is fetched, for example to go through your own server. |

Every file is checked against the manifest's `bytes` and `sha256` before it is used, from a download, from storage and from the bundled copy. A release whose `format_version` is newer than the package reads (`SUPPORTED_FORMAT_VERSION`, 13) is refused and the last good copy stays open. Fields, facts, kinds and manifest entries the package does not know are kept as they came and otherwise ignored.

### `Places`

| | |
| --- | --- |
| `update({ signal }?)` | Fetches the manifest and, only when its `data_version` differs from the open one, downloads, checks, stores and opens the new release. Never throws. Answers `{ status, dataVersion, reason?, stored?, message? }`, where `status` is `up_to_date`, `updated`, `format_unsupported` or `failed`, and `reason` is `network`, `manifest`, `checksum`, `gunzip` or `parse`. In every case but `updated` the open release stays as it was. `stored: false` means the new release is open but could not be stored, for example on a full disk. Calls made while one runs share it, including its `signal`; the check `openPlaces` starts has none, so a call made while it runs cannot stop it. |
| `lastUpdate` | The result of the last finished check, including the download `openPlaces` waited for and the check it started, or `null` before one finishes. |
| `get(id)` | The place with this id. A merged id leads to the place it was merged into. `undefined` when the id was removed. |
| `resolveId(id)` | The id a stored id points at now (itself, or the place it was merged into), or `undefined`. Use it to move a saved favourite or note. |
| `near(lat, lon, { radiusKm, kinds, groups, limit }?)` | Places within `radiusKm` (default 25) of a point, nearest first, as `{ place, distanceKm }`, at most `limit` (default 50). |
| `displayName(place)` | `{ text, from }`: the place's name (`from: "name"`), else its Label (`"label"`), else its kind's label (`"kind"`). |
| `all()` | Every place. |
| `size`, `dataVersion`, `info` | The open release: its `data_version`, format, release tag, when it was made and where the copy came from (`download`, `storage` or `bundled`). |
| `attribution` | The attribution line. |

About half of all places have no name. A place to stay without one may have a Label, a description such as "Campground by Black Bobs Creek". Show a Label as a description, never as the place's name, and never send it back in a report as a name.

`displayName`, `kindLabel` and `KINDS` are also exported on their own. The `Place` and `Facts` types are generated from the release schema. Every fact is optional: a missing fact means not known, never no.

### Storage

A storage keeps a few files by name: `read(key)`, `write(key, bytes)` and `remove(key)`. New files are written before the manifest, and the old files go only after it, so a run that stops half way leaves the last good copy.

- `memoryStorage()` from `@opencampingdb/places`: keeps nothing between runs.
- `nodeFileStorage(directory)` from `@opencampingdb/places/node`: a folder on disk.
- `expoFileStorage({ directory?, folder? })` from `@opencampingdb/places/expo`: a folder in the app's document directory, through expo-file-system. The system never clears the document directory, but iOS backs it up; pass `directory: Paths.cache` to keep the data out of backups, at the cost of the system clearing it when space runs low.

Write your own for any other place, such as IndexedDB in a browser. Open one `Places` per storage at a time.

### React Native and Expo

Install expo-file-system (Expo SDK 58 or later) for the Expo storage. It is an optional peer dependency and only `@opencampingdb/places/expo` loads it.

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

[`examples/expo`](examples/expo) is a small working app: places near you, a place page with the attribution, offline use, and one report through the feedback SDK.

### In a browser

GitHub's release download links send no CORS headers, so a web page cannot fetch them directly. Serve the manifest and files from your own server, or through a proxy, and pass `manifestUrl` and `rewriteUrl`.

## Reporting problems

Open an issue on [opencampingdb/places-js](https://github.com/opencampingdb/places-js/issues) for a problem with this package. For a problem with the data itself, such as a damaged release or a checksum that keeps failing, open an issue on [opencampingdb/data](https://github.com/opencampingdb/data/issues). To send what travellers report about a place, use the feedback SDK in [opencampingdb/feedback-engine](https://github.com/opencampingdb/feedback-engine).

## Licence

The package is under the Apache License 2.0. The data it reads is under the ODbL 1.0, with contents under the DbCL 1.0: see the [data repository](https://github.com/opencampingdb/data).
