import * as Location from "expo-location";

export interface Point {
  lat: number;
  lon: number;
  /** True when the phone's location was used, false for the fallback point. */
  fromDevice: boolean;
}

/** Used when location is refused or unavailable: Sydney. */
export const FALLBACK: Point = { lat: -33.87, lon: 151.21, fromDevice: false };

/** The phone's location, or the fallback point when permission is refused or there is no fix. */
export async function whereAmI(): Promise<Point> {
  try {
    const { status } = await Location.requestForegroundPermissionsAsync();
    if (status !== "granted") return FALLBACK;
    const last = await Location.getLastKnownPositionAsync();
    const position = last ?? (await Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.Balanced }));
    return { lat: position.coords.latitude, lon: position.coords.longitude, fromDevice: true };
  } catch {
    return FALLBACK;
  }
}
