# Example Expo app

A small React Native app, built with Expo, that reads Open Camping DB through `@opencampingdb/places`. Copy from it freely.

It shows:

- **Places near you.** The app asks for location with expo-location and lists the nearest places to stay within 50 km (`groups: ["overnight"]`). If permission is refused or there is no fix, it uses a fallback point in Sydney and says so.
- **A place page.** Its name, or its kind with its Label as a description when it has no name, and every fact the release holds. A missing fact means not known, so it is not listed.
- **The attribution.** Every screen shows the attribution line with links to the OpenStreetMap copyright page and Open Camping DB.
- **Offline use, from the first launch.** The app ships the release's SQLite database. The first launch copies it into the app's document directory and opens it through `expoSqliteDatabase`, with no network. Every later launch opens that copy at once and checks for a newer release afterwards, applying the release's changesets when it can.
- **One report, only with your own key.** The place page can send a check that the place is still there through `@opencampingdb/feedback`, after the traveller agrees to the consent text. Sending is off until you set your own app key and intake address. This example never ships a key.

The code is in `App.tsx` and `src/`. `src/data.ts` is the part most apps need.

## Run it

The read package comes from this repository, so build it first:

```sh
# at the repository root
npm ci
npm run build

# then here
cd examples/expo
npm ci
node scripts/bundle-release.mjs   # the database to ship, about 22 MB to download and 150 MB unpacked
npx expo run:android   # or npx expo run:ios
```

`npx expo run:android` and `npx expo run:ios` make a development build. Every module the app uses (expo-sqlite, expo-file-system, expo-asset, expo-location, expo-crypto, expo-constants and AsyncStorage) is also in Expo Go, so `npx expo start` and Expo Go work too.

`scripts/bundle-release.mjs` downloads the latest release's `manifest.json` and `ocdb.sqlite.gz`, checks the database against the manifest's size and SHA-256, and writes `assets/ocdb/manifest.json` and `assets/ocdb/ocdb.db` unpacked. Run it again before each build you ship, so new installs start from a recent release. `assets/ocdb` is not committed.

After changing the read package, run `npm run build` at the root again and `npm install` here: `.npmrc` sets `install-links`, so the package is copied into `node_modules` as it would be from npm, not linked.

## Turn on sending

Set your own intake address and app key, either as environment variables:

```sh
EXPO_PUBLIC_FEEDBACK_ENDPOINT=https://feedback.example.org EXPO_PUBLIC_FEEDBACK_APP_KEY=your-app-key npx expo start
```

or under `expo.extra` in `app.json`:

```json
"extra": { "feedbackEndpoint": "https://feedback.example.org", "feedbackAppKey": "your-app-key" }
```

The address must start with `https://`. With either missing, the place page says sending is off. Variables that start with `EXPO_PUBLIC_` are built into the app, so anyone with the app can read them: an app key identifies your app, it is not a secret. Don't commit yours to a public repository.

## The feedback SDK

`@opencampingdb/feedback` is not on npm yet. `vendor/opencampingdb-feedback-0.43.0.tgz` was built and packed from [opencampingdb/feedback-engine](https://github.com/opencampingdb/feedback-engine) at commit `045a15cf57fe27f2b405024312996bdafc2845a8`, as its integration guide shows:

```sh
git clone https://github.com/opencampingdb/feedback-engine.git
cd feedback-engine
git checkout 045a15cf57fe27f2b405024312996bdafc2845a8
npm ci
npm run build -w packages/sdk
npm pack -w packages/sdk
```

Once the SDK is published, switch to the npm version: `npm install @opencampingdb/feedback`, then delete `vendor/`.

## Notes for your own app

- `src/data.ts` passes fflate's streaming `Gunzip`: Expo has no native gunzip, and the package uses it only for a downloaded database or changeset, a piece at a time.
- Apps that read the NDJSON files instead (see the package [README](../../README.md#which-backend-to-use)) pass a `gunzip` and a native `sha256`, such as expo-crypto's `digest`, or they spend seconds under Hermes on every launch.
- `openPlaces` swaps a newer release in when its check finishes, and calls `onUpdate`. The app lists again from it then.
