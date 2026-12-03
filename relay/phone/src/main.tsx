// The phone page: starts from the pairing link or the pairing this phone kept, and draws one
// of three screens. Served by the relay at `/pair` for 4G, and by the computer itself on Wi-Fi and
// Tailscale; everything it says through the relay is sealed in this page before the relay
// carries it. The phone app (`app.tsx`) draws the same screens and reaches the computer its own way.
import { render } from "preact";
import { start } from "./controller";
import { choose, load, looksLikeLink, save, type Start } from "./link";
import type { Socket } from "./session";
import { deviceName, Root } from "./shell";

/** Read the address once, and take a pairing link out of it before anything else can see it. */
function starting(): Start {
  const first = choose(load(localStorage), location.hash);
  if (looksLikeLink(location.hash)) history.replaceState(null, "", location.pathname);
  return first;
}

const scheme = location.protocol === "https:" ? "wss" : "ws";
const begin = (pairing: Start["pairing"]) =>
  start(pairing, {
    dial: (r) => new WebSocket(`${scheme}://${location.host}/d/${r}`) as unknown as Socket,
    ask: (input, init) => fetch(input, init),
    keep: (kept) => save(localStorage, kept),
    deviceName: deviceName(),
  });

render(<Root first={starting()} begin={begin} />, document.getElementById("app")!);
