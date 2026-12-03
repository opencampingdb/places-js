import { FlatList, Pressable, StyleSheet, Text, View } from "react-native";
import { kindLabel, type NearbyPlace, type Places } from "@opencampingdb/places";
import type { Point } from "./location";

interface Props {
  places: Places;
  point: Point;
  nearby: NearbyPlace[];
  radiusKm: number;
  limit: number;
  onOpen: (id: string) => void;
}

export function PlaceList({ places, point, nearby, radiusKm, limit, onOpen }: Props) {
  const where = point.fromDevice ? "you" : "Sydney (location is off, so this is the fallback point)";
  return (
    <FlatList
      style={styles.list}
      data={nearby}
      keyExtractor={(item) => item.place.id}
      ListHeaderComponent={
        <Text style={styles.where}>
          {nearby.length === limit ? `The nearest ${limit} places to stay` : `${nearby.length} places to stay`} within {radiusKm} km of {where}
        </Text>
      }
      ListEmptyComponent={<Text style={styles.empty}>No places to stay within {radiusKm} km.</Text>}
      renderItem={({ item }) => {
        const name = places.displayName(item.place);
        return (
          <Pressable style={styles.row} onPress={() => onOpen(item.place.id)} accessibilityRole="button">
            <View style={styles.rowText}>
              {/* A Label describes a place with no name: never show it as a name. */}
              <Text style={styles.title}>{name.from === "name" ? name.text : kindLabel(item.place.kind)}</Text>
              {name.from === "name" ? <Text style={styles.subtitle}>{kindLabel(item.place.kind)}</Text> : null}
              {name.from === "label" ? <Text style={styles.subtitle}>{name.text}</Text> : null}
            </View>
            <Text style={styles.distance}>{item.distanceKm.toFixed(1)} km</Text>
          </Pressable>
        );
      }}
    />
  );
}

const styles = StyleSheet.create({
  list: { flex: 1 },
  where: { padding: 16, color: "#555" },
  empty: { padding: 16 },
  row: { flexDirection: "row", alignItems: "center", paddingHorizontal: 16, paddingVertical: 12, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: "#ddd" },
  rowText: { flex: 1 },
  title: { fontSize: 16, fontWeight: "600" },
  subtitle: { fontSize: 13, color: "#666", marginTop: 2 },
  distance: { fontSize: 13, color: "#333", marginLeft: 12 },
});
