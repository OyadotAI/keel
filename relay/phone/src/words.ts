// The sentences the page says about the connection, in one place so the pairing screen and
// the banner over the other screens cannot say different things about the same state.
import type { Why } from "./connection";

export interface Notice {
  title: string;
  body: string;
}

/** What each reason the connection stopped reads as. `name` is the computer's. */
export const STOPPED: Record<Why, (name: string) => Notice> = {
  offline: (name) => ({ title: `${name} is offline.`, body: "Open Oya Factory on it and keep it awake." }),
  "no-plan": (name) => ({ title: "4G is paused.", body: `The Oya account on ${name} isn’t on a paid plan.` }),
  "signed-out": (name) => ({ title: "4G is paused.", body: `Sign in to Oya on ${name}.` }),
  "too-many": (name) => ({ title: `Too many phones are connected to ${name}.`, body: "Close Oya Factory on another phone, then try again." }),
  impostor: () => ({ title: "This is not the computer you paired.", body: "Nothing was sent. Pair again from your computer." }),
};

/** After this long reconnecting, the banner says what to check. */
export const STILL_TRYING_MS = 30_000;

/** "123 456": the code as the computer draws it. */
export const spaced = (code: string) => `${code.slice(0, 3)} ${code.slice(3)}`;

/** What is not on the phone yet, said rather than discovered. */
export const NOT_YET = "Not on the phone yet: stopping a terminal lane, diffs, starting or finishing lanes, previews and settings.";
