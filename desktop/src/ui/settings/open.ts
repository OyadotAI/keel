// Opening Settings at one of its sections, from a button elsewhere in the window. The section
// wanted is handed over once: Settings opened any other way starts at the top, as it always has.
import { useStore } from "../../store";
import type { SETTINGS_DESTINATIONS } from "./constants";

export type Destination = typeof SETTINGS_DESTINATIONS[number]["id"];

let wanted: Destination | undefined;

/** Open Settings and land on `at`. */
export function openSettings(at: Destination) {
  wanted = at;
  useStore.setState({ settings: true, extensions: false, creating: false });
}

/** The section the opener asked for, once. */
export function takeWanted(): Destination | undefined {
  const at = wanted;
  wanted = undefined;
  return at;
}
