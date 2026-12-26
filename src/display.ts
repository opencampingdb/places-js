import { KINDS, type Place } from "./generated.js";

/** The line every screen that shows Open Camping DB data must show. */
export const ATTRIBUTION = "© OpenStreetMap contributors, Open Camping DB. Addresses: G-NAF and suburb boundaries © Geoscape Australia";

/** Where the attribution should link. */
export const ATTRIBUTION_LINKS: readonly string[] = ["https://www.openstreetmap.org/copyright", "https://github.com/opencampingdb/data"];

/** What to show for a place, and where the text came from. */
export interface DisplayName {
  text: string;
  /**
   * `name`: the place's own name. `label`: a description of a place to stay
   * with no name, such as "Campground by Black Bobs Creek". Show it as a
   * description, never as the place's name, and never send it in a report as
   * a name. `kind`: the kind's label, for a place with neither.
   */
  from: "name" | "label" | "kind";
}

/** The label of a kind, such as "Free camp". A kind this package does not know is spelt out from its code. */
export function kindLabel(kind: string): string {
  const known = KINDS[kind];
  if (known) return known.label;
  const words = kind.replace(/_/g, " ").trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** The place's name, else its Label, else its kind's label. */
export function displayName(place: Place): DisplayName {
  if (typeof place.name === "string" && place.name.trim() !== "") return { text: place.name, from: "name" };
  const label = place.label;
  if (label && typeof label.text === "string" && label.text.trim() !== "") return { text: label.text, from: "label" };
  return { text: kindLabel(place.kind), from: "kind" };
}
