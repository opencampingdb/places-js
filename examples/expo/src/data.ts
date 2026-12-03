import { CryptoDigestAlgorithm, digest } from "expo-crypto";
import { gunzipSync } from "fflate";
import { openPlaces, type Places, type UpdateResult } from "@opencampingdb/places";
import { expoFileStorage } from "@opencampingdb/places/expo";

/**
 * Opens Open Camping DB. The first launch downloads the latest release and
 * keeps it in the app's document directory. Every later launch opens that
 * copy at once, with or without a network, and checks for a newer release
 * afterwards. `onUpdate` hears when a newer release has been swapped in.
 */
export function openExamplePlaces(onUpdate: (result: UpdateResult) => void): Promise<Places> {
  return openPlaces({
    storage: expoFileStorage(),
    // React Native has no DecompressionStream.
    gunzip: (bytes) => gunzipSync(bytes),
    // The package's plain JavaScript SHA-256 takes seconds on a full release
    // under Hermes. expo-crypto's digest is native.
    sha256: (bytes) => digest(CryptoDigestAlgorithm.SHA256, bytes),
    onUpdate,
  });
}
