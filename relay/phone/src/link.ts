// The pairing link's fragment, and the pairing this phone keeps afterwards.
//
// Everything that matters in the link is after the `#`, which a browser never sends to a
// server. The pairing is kept in this origin's storage: anyone holding the unlocked phone can
// use it, and removing the phone in Settings › Devices on the computer is what ends it.

/** What a phone needs to reach one computer. */
export interface Pairing {
  /**
   * Paired on the computer's own network (Wi-Fi or Tailscale): the page was served by the
   * computer itself and talks straight to it. There is then no relay, no rendezvous id and no
   * key to pin, and `r` and `k` are empty.
   */
  direct?: boolean;
  /** In the phone app, paired on the computer's own network: its address, `192.168.1.4:7787`. */
  address?: string;
  /** In the phone app, paired through 4G: the relay the link named, `relay.oyabrowser.com`. */
  relay?: string;
  /** The computer's rendezvous id on the relay. */
  r: string;
  /** The pin: SHA-256 of the computer's long-term key. Checked on every session. */
  k: string;
  name: string;
  /** The link's one-use secret, until it has been redeemed. */
  secret?: string;
  token?: string;
  /** The confirmation code of the session that redeemed the link, shown until confirmed. */
  code?: string;
  /** When the link was redeemed, to know when two minutes without a confirmation are up. */
  since?: number;
  confirmed?: boolean;
}

const VERSION = "2";
/** A link to the page on the computer itself: its code is six digits, typed or scanned. */
const DIRECT = "1";
const CODE = /^[0-9]{6}$/;
const RENDEZVOUS = /^[A-Za-z0-9_-]{22}$/;
const PIN = /^[A-Za-z0-9_-]{43}$/;
const SECRET = /^[0-9a-f]{32}$/;
const KEY = "oya-factory.pairing";
/** A computer's name is a label; a link is not a place to write a paragraph on this page. */
const NAME = 40;

/** The pairing a link's fragment describes; nothing for a fragment that is not a whole link. */
export function parse(fragment: string): Pairing | undefined {
  const fields = new URLSearchParams(fragment.replace(/^#/, ""));
  const code = fields.get("c") ?? "";
  const named = fields.get("n")?.trim().slice(0, NAME) || "your computer";
  if (fields.get("v") === DIRECT) return CODE.test(code) ? { direct: true, r: "", k: "", secret: code, name: named } : undefined;
  const [r, k, secret] = [fields.get("r") ?? "", fields.get("k") ?? "", fields.get("s") ?? ""];
  if (fields.get("v") !== VERSION || !RENDEZVOUS.test(r) || !PIN.test(k) || !SECRET.test(secret)) return undefined;
  return { r, k, secret, name: fields.get("n")?.trim().slice(0, NAME) || "your computer" };
}

/** Whether a fragment is a pairing link at all, whole or not (as opposed to a screen's route). */
export const looksLikeLink = (fragment: string) => /[#&]v=/.test(fragment);

/** The stored pairing, if this phone has one that still reads as one. */
export function load(storage: Storage): Pairing | undefined {
  try {
    const saved = JSON.parse(storage.getItem(KEY) ?? "null") as Pairing | null;
    return saved && (saved.direct || (RENDEZVOUS.test(saved.r) && PIN.test(saved.k))) ? saved : undefined;
  } catch {
    return undefined;
  }
}

/** Keep `pairing`, or forget the one kept. */
export function save(storage: Storage, pairing: Pairing | undefined) {
  try {
    if (pairing) storage.setItem(KEY, JSON.stringify(pairing));
    else storage.removeItem(KEY);
  } catch {
    // Private browsing with storage off: the pairing lasts as long as the tab.
  }
}

/** What the address and this phone's storage say to start with. */
export interface Start {
  pairing: Pairing | "bad" | undefined;
  /** A link for another computer arrived while this phone is paired: the person chooses. */
  instead?: Pairing;
}

/**
 * Which pairing to start with, given the one kept and the address's fragment.
 *
 * A link is never kept until the computer has accepted it, and never replaces a confirmed
 * pairing without the person saying so: a link somebody sent must not be able to un-pair this
 * phone, or quietly point it at another computer under a familiar name.
 */
export function choose(stored: Pairing | undefined, fragment: string): Start {
  if (!looksLikeLink(fragment)) return { pairing: stored };
  const linked = parse(fragment);
  if (!linked) return { pairing: stored ?? "bad" };
  // A link to the computer's own page can only pair with the computer serving this page, and
  // what is kept belongs to this address alone: there is nobody else it could point at.
  if (linked.direct) return { pairing: linked };
  if (!stored?.confirmed) return { pairing: linked };
  return linked.r === stored.r ? { pairing: stored } : { pairing: stored, instead: linked };
}

/** The relays a 4G link may name in the app: Oya's own, and no other. A link naming another
 *  host would have the app send its pairing secret there. */
export const RELAYS = ["relay.oyabrowser.com", "oya-factory-relay.mk-c73.workers.dev"];
/** An address a computer on this phone's network could have: an IPv4 address and a port. */
const ADDRESS = /^(\d{1,3})\.(\d{1,3})\.\d{1,3}\.\d{1,3}:\d{1,5}$/;

/** Whether `host` (an `ip:port`) is on a private, link-local or tailnet range. */
function onThisNetwork(host: string): boolean {
  const match = ADDRESS.exec(host);
  if (!match) return false;
  const [a, b] = [Number(match[1]), Number(match[2])];
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127);
}

/**
 * A whole pairing link, as the app gets it from the camera or the clipboard: the code is in the
 * fragment, and where to reach the computer is the link's own address. Nothing for anything that
 * is not one of Oya Factory's links.
 */
export function parseLink(text: string): Pairing | undefined {
  let url: URL;
  try {
    url = new URL(text.trim());
  } catch {
    return undefined;
  }
  const pairing = parse(url.hash);
  if (!pairing || url.pathname !== "/pair") return undefined;
  if (pairing.direct) return url.protocol === "http:" && onThisNetwork(url.host) ? { ...pairing, address: url.host } : undefined;
  return url.protocol === "https:" && RELAYS.includes(url.host) ? { ...pairing, relay: url.host } : undefined;
}
