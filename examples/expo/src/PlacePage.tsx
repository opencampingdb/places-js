import { useState } from "react";
import { Alert, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { kindLabel, type Place, type Places } from "@opencampingdb/places";
import { CONSENT_TEXT, CONSENT_TITLE } from "@opencampingdb/feedback";
import { Attribution } from "./Attribution";
import { feedbackClient, today } from "./feedback";

interface Props {
  places: Places;
  place: Place;
  onBack: () => void;
}

type Address = NonNullable<Place["facts"]["address"]>;

/** An address on one line, such as "190 Bathurst Road, Katoomba NSW 2780". */
function addressText(a: Address): string {
  const street = [a.unit ? `${a.unit}/` : "", a.housenumber ? `${a.housenumber} ` : "", a.street ?? a.place ?? ""].join("").trim();
  const area = [a.suburb, a.state, a.postcode].filter(Boolean).join(" ");
  return [street, area].filter(Boolean).join(", ");
}

/** A fact's value as text. A missing fact means not known, so it is simply not listed. */
function valueText(value: unknown): string {
  if (value === true) return "yes";
  if (value === false) return "no";
  if (typeof value === "string" || typeof value === "number") return String(value);
  if (Array.isArray(value)) return value.map(valueText).join(", ");
  if (value && typeof value === "object") {
    // Nearby facts, such as the nearest waterway, carry a name and a distance.
    const { name, distance_m } = value as { name?: unknown; distance_m?: unknown };
    const away = typeof distance_m === "number" ? `${distance_m} m away` : null;
    if (typeof name === "string") return away ? `${name}, ${away}` : name;
    if (away) return away;
    // An address and other objects: their plain values, in order.
    return Object.values(value)
      .filter((v) => typeof v === "string" || typeof v === "number")
      .join(", ");
  }
  return String(value);
}

export function PlacePage({ places, place, onBack }: Props) {
  const name = places.displayName(place);
  const facts = Object.entries(place.facts ?? {}).filter(([, value]) => value !== null && value !== undefined);
  const client = feedbackClient();
  const [sent, setSent] = useState<string | null>(null);

  const askAndSend = () => {
    if (!client) return;
    Alert.alert(CONSENT_TITLE, CONSENT_TEXT, [
      { text: "Cancel", style: "cancel" },
      {
        text: "Agree and send",
        onPress: async () => {
          try {
            const result = await client.check({ place: place.id, check: { visited: today(), still_there: true }, consent: true });
            setSent(result.status === "rejected" ? `Not taken (HTTP ${result.httpStatus})` : result.status === "sent" ? "Sent" : "Saved, and will be sent when there is a connection");
          } catch (error) {
            setSent(`Not sent: ${error instanceof Error ? error.message : String(error)}`);
          }
        },
      },
    ]);
  };

  return (
    <View style={styles.screen}>
      <ScrollView contentContainerStyle={styles.content}>
        <Pressable onPress={onBack} accessibilityRole="button" style={styles.back}>
          <Text style={styles.backText}>Back</Text>
        </Pressable>
        <Text style={styles.title}>{name.from === "name" ? name.text : kindLabel(place.kind)}</Text>
        {name.from === "label" ? <Text style={styles.label}>{name.text}</Text> : null}
        <Text style={styles.meta}>
          {kindLabel(place.kind)} · {place.location.lat.toFixed(5)}, {place.location.lon.toFixed(5)}
        </Text>

        <Text style={styles.heading}>Facts</Text>
        {facts.length === 0 ? <Text style={styles.meta}>Nothing known yet.</Text> : null}
        {facts.map(([fact, value]) => (
          <View key={fact} style={styles.fact}>
            <Text style={styles.factName}>{fact.replace(/_/g, " ")}</Text>
            <Text style={styles.factValue}>{fact === "address" ? addressText(value as Address) : valueText(value)}</Text>
          </View>
        ))}

        <Text style={styles.heading}>Feedback</Text>
        {client ? (
          <>
            <Pressable onPress={askAndSend} style={styles.button} accessibilityRole="button">
              <Text style={styles.buttonText}>Report it is still here today</Text>
            </Pressable>
            {sent ? <Text style={styles.meta}>{sent}</Text> : null}
          </>
        ) : (
          <Text style={styles.meta}>Sending is off. Set your own app key and intake address to turn it on (see the README).</Text>
        )}
      </ScrollView>
      <Attribution text={places.attribution} />
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  content: { padding: 16 },
  back: { paddingVertical: 8, alignSelf: "flex-start" },
  backText: { color: "#0a58ca", fontSize: 16 },
  title: { fontSize: 22, fontWeight: "700", marginTop: 8 },
  label: { fontSize: 15, color: "#444", marginTop: 4, fontStyle: "italic" },
  meta: { fontSize: 13, color: "#666", marginTop: 6 },
  heading: { fontSize: 17, fontWeight: "600", marginTop: 24, marginBottom: 4 },
  fact: { flexDirection: "row", justifyContent: "space-between", paddingVertical: 6, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: "#eee" },
  factName: { fontSize: 14, color: "#333", flex: 1 },
  factValue: { fontSize: 14, color: "#111", flex: 1, textAlign: "right" },
  button: { backgroundColor: "#0a58ca", padding: 12, borderRadius: 8, marginTop: 8, alignItems: "center" },
  buttonText: { color: "white", fontWeight: "600" },
});
