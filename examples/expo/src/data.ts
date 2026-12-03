import { Gunzip } from "fflate";
import { openPlaces, type Places, type UpdateResult } from "@opencampingdb/places";
import { expoSqliteDatabase } from "@opencampingdb/places/expo-sqlite";

/**
 * Opens Open Camping DB from the release's SQLite database. The app ships a
 * copy (scripts/bundle-release.mjs puts it in assets/ocdb), so the first
 * launch copies it into the app's document directory and opens it with no
 * network. Every later launch opens that copy at once, and checks for a newer
 * release afterwards: through the release's changesets when there is a path
 * from the copy's release, else the whole database. `onUpdate` hears when a
 * newer release has been swapped in.
 */
export function openExamplePlaces(onUpdate: (result: UpdateResult) => void): Promise<Places> {
  return openPlaces({
    sqlite: expoSqliteDatabase({
      // Expo has no native gunzip; fflate's streaming Gunzip runs a piece at a time.
      gunzip: Gunzip,
      bundled: { manifest: require("../assets/ocdb/manifest.json"), database: require("../assets/ocdb/ocdb.db") },
    }),
    onUpdate,
  });
}
