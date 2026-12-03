import { useCallback, useEffect, useState } from "react";
import { ActivityIndicator, AppState, StyleSheet, Text, View } from "react-native";
import { StatusBar } from "expo-status-bar";
import { SafeAreaProvider, SafeAreaView } from "react-native-safe-area-context";
import type { NearbyPlace, Places, UpdateResult } from "@opencampingdb/places";
import { Attribution } from "./src/Attribution";
import { openExamplePlaces } from "./src/data";
import { feedbackClient } from "./src/feedback";
import { whereAmI, type Point } from "./src/location";
import { PlaceList } from "./src/PlaceList";
import { PlacePage } from "./src/PlacePage";

const RADIUS_KM = 50;
const LIMIT = 100;

type State =
  | { status: "opening" }
  | { status: "failed"; message: string }
  | { status: "open"; places: Places; point: Point; nearby: NearbyPlace[]; openedMs: number };

export default function App() {
  const [state, setState] = useState<State>({ status: "opening" });
  const [selected, setSelected] = useState<string | null>(null);

  const show = useCallback((places: Places, point: Point, openedMs: number) => {
    setState({ status: "open", places, point, openedMs, nearby: places.near(point.lat, point.lon, { radiusKm: RADIUS_KM, groups: ["overnight"], limit: LIMIT }) });
  }, []);

  // Reports saved while offline go out when the app comes back to the foreground.
  useEffect(() => {
    const subscription = AppState.addEventListener("change", (status) => {
      if (status === "active") feedbackClient()?.flush().catch(() => {});
    });
    return () => subscription.remove();
  }, []);

  useEffect(() => {
    let point: Point | null = null;
    let opened: { places: Places; ms: number } | null = null;
    const started = Date.now();
    // When a newer release arrives in the background, list again from it.
    const onUpdate = (result: UpdateResult) => {
      if (result.status === "updated" && opened && point) show(opened.places, point, opened.ms);
    };
    let openedMs = 0;
    const opening = openExamplePlaces(onUpdate).then((places) => {
      openedMs = Date.now() - started;
      return places;
    });
    Promise.all([opening, whereAmI()])
      .then(([places, where]) => {
        opened = { places, ms: openedMs };
        point = where;
        show(places, where, opened.ms);
      })
      .catch((error: unknown) => setState({ status: "failed", message: error instanceof Error ? error.message : String(error) }));
  }, [show]);

  let body;
  if (state.status === "opening") {
    body = (
      <View style={styles.centre}>
        <ActivityIndicator />
        <Text style={styles.note}>Opening Open Camping DB. The first launch downloads the latest release.</Text>
      </View>
    );
  } else if (state.status === "failed") {
    body = (
      <View style={styles.centre}>
        <Text style={styles.note}>Could not open the data: {state.message}</Text>
        <Attribution />
      </View>
    );
  } else {
    const place = selected ? state.places.get(selected) : undefined;
    body = place ? (
      <PlacePage places={state.places} place={place} onBack={() => setSelected(null)} />
    ) : (
      <View style={styles.screen}>
        <Text style={styles.release}>
          Release {state.places.info.release ?? state.places.dataVersion} from {state.places.info.source}, {state.places.size.toLocaleString()} places, opened in{" "}
          {(state.openedMs / 1000).toFixed(1)} s
        </Text>
        <PlaceList places={state.places} point={state.point} nearby={state.nearby} radiusKm={RADIUS_KM} limit={LIMIT} onOpen={setSelected} />
        <Attribution text={state.places.attribution} />
      </View>
    );
  }

  return (
    <SafeAreaProvider>
      <SafeAreaView style={styles.screen}>
        {body}
        <StatusBar style="auto" />
      </SafeAreaView>
    </SafeAreaProvider>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: "#fff" },
  centre: { flex: 1, alignItems: "center", justifyContent: "center", padding: 24, gap: 12 },
  note: { textAlign: "center", color: "#444" },
  release: { fontSize: 12, color: "#666", paddingHorizontal: 16, paddingVertical: 8, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: "#ccc" },
});
