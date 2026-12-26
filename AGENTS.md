# Agents working in this repository

Open Camping DB is neutral. Nothing specific to any app, company or person that uses it goes in this repository: not in code, tests, examples, docs, configuration, commit messages, issues or pull requests. Examples use `example-app` and `com.example.app`. The Neutral workflow fails when a file or commit message matches the organisation's list of terms.

**The code now lives in [ocdb-js](https://github.com/opencampingdb/ocdb-js), in `src/places`. Make changes there.** This repository keeps the last version of the old package for the apps still on it.

This repository holds `@opencampingdb/places`, the package a Connecting app (an app that reads Open Camping DB releases) uses to read them. Keep it generic: a capability one app needs belongs here only when any Connecting app could use it.

## Running the checks

```sh
npm ci
npm run typecheck
npm test          # compiles src and test to .test-build, then runs node --test
npm run build     # writes dist
node scripts/check-dist.mjs
```

The example app in `examples/expo` installs the built package (run `npm run build` first), then `npm ci`, `node scripts/bundle-release.mjs` (downloads the latest database to ship, about 22 MB), `npx tsc --noEmit` and `npx expo export --platform android --platform ios` in that folder. CI runs the same; the app itself is checked by hand on a simulator or emulator.

Tests go through the public API against the fixture release in `test/fixtures/release`, served by a fake fetch (`test/helpers.ts`). The SQLite tests build the fixture's database and changesets with `node:sqlite` (`test/sqlite-helpers.ts`), so they skip on Node 20, which has none. Test what a Connecting app sees, not private helpers. They use `node:test`, so they run on every Node version the package supports (20 and later).

## Rules for the code

- No runtime dependencies. `src/index.ts` and everything it imports must run in Node, browsers and React Native: no Node built-ins, no Expo. `scripts/check-dist.mjs` checks this. Node code goes in `src/node.ts` and Expo code in `src/expo.ts` and `src/expo-sqlite.ts`, each its own entry point.
- Two backends sit behind the same `openPlaces` and `Places`: NDJSON (`src/places.ts`, for Node and browsers) and SQLite (`src/sqlite.ts`, for iOS and Android). The SQLite backend reaches the platform only through `SqliteHost`: `src/expo-sqlite-host.ts` on phones, `test/sqlite-helpers.ts` over `node:sqlite` in tests. A change to what `Places` answers goes in both, and `test/sqlite.test.ts` checks they answer alike.
- `src/search.ts` and `src/route.ts` answer as the Swift and Kotlin packages do. `test/fixtures/search.json` and `along.json` are the same files in all three: change one and change the others.
- The database's tables, layouts and changeset rules are the data repository's (`pipeline/database.py`, `docs/connecting/sqlite-and-changesets.md`). Add a layout to `SUPPORTED_LAYOUT_VERSIONS` only once the queries read it, and keep the updater's choices (path, fallback to the whole database, `older_release`, remembered failures, files only from the release downloads of the manifest's database) in step with the feedback SDK's `createReleaseUpdater`.
- Check every file against the manifest's `bytes` and `sha256` before using it. Never open a release whose `format_version` is newer than `SUPPORTED_FORMAT_VERSION`, and never let a failed update or an older release replace the last good copy.
- Ignore fields, facts and manifest entries the package does not know, and keep them on the records.
- `src/generated.ts` comes from the data repository's schema. Do not edit it: run `node scripts/generate-types.mjs <commit of opencampingdb/data>`.
- Check the current Expo docs before changing `src/expo-storage.ts`.

## Versions and publishing

Bump `version` in `package.json` on every change that reaches apps: patch for a fix, minor for a new call, option, field or type, and, before 1.0.0, minor for a breaking change too, saying in the PR what apps must change. A maintainer publishes by pushing the tag `v<version>` on main: `.github/workflows/publish.yml` checks the tag matches `package.json`, runs the checks, publishes to npm with trusted publishing and provenance, and makes a GitHub release with notes. No npm token is stored anywhere. Agents do not push tags.
