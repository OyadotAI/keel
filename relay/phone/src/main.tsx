// The phone page: starts from the pairing link or the pairing this phone kept, and draws one
// of three screens. Served by the relay at `/pair`; everything it says to the computer is
// sealed in this page before the relay carries it.
import { render } from "preact";
import { useEffect, useState } from "preact/hooks";
import { HOME_POLL_MS, start, type Controller, type State } from "./controller";
import { HomeScreen } from "./home";
import { LaneScreen } from "./lane";
import { choose, load, looksLikeLink, save, type Pairing, type Start } from "./link";
import { PairScreen } from "./pair";
import type { Socket } from "./session";
import { useStore } from "./store";
import { STILL_TRYING_MS, STOPPED } from "./words";

const LANE = /^#lane\/([^/]+)\/(.+)$/;

/** Read the address once, and take a pairing link out of it before anything else can see it. */
function starting(): Start {
  const first = choose(load(localStorage), location.hash);
  if (looksLikeLink(location.hash)) history.replaceState(null, "", location.pathname);
  return first;
}

function deviceName(): string {
  const agent = navigator.userAgent;
  return /iPhone/.test(agent) ? "iPhone" : /iPad/.test(agent) ? "iPad" : /Android/.test(agent) ? "Android phone" : "Phone";
}

function route(app: Controller) {
  const lane = LANE.exec(location.hash);
  const open = app.store.get().open;
  let id: string | undefined;
  try {
    id = lane ? decodeURIComponent(lane[2]) : undefined;
  } catch {
    // Not an address this page wrote.
  }
  if (!lane || !id) return app.leave();
  const project = lane[1];
  if (open?.project !== project || open.lane !== id) app.open(project, id);
}

function Banner({ state, app }: { state: State; app: Controller }) {
  const [, tick] = useState(0);
  const { status, name } = state;
  useEffect(() => {
    if (status.kind !== "reconnecting") return;
    const timer = setTimeout(() => tick((n) => n + 1), STILL_TRYING_MS);
    return () => clearTimeout(timer);
  }, [status.kind]);
  if (status.kind === "online" || status.kind === "connecting") return null;
  if (status.kind === "stopped") {
    const notice = STOPPED[status.why](name);
    return <div class="banner" role="alert">{notice.title} {notice.body} <button class="link" onClick={app.retry}>Try again</button></div>;
  }
  const long = Date.now() - status.since >= STILL_TRYING_MS;
  return (
    <div class="banner" role="status">
      Reconnecting… your draft is saved.{long && ` Still trying. Check that ${name} is awake.`} <button class="link" onClick={app.retry}>Try now</button>
    </div>
  );
}

function App({ app }: { app: Controller }) {
  const state = useStore(app.store, (s) => s);
  const paired = state.pair.kind === "paired";
  useEffect(() => {
    if (!paired) return;
    route(app);
    // A pairing link opened in this same tab changes only the fragment: start over, so it is
    // handled (and taken out of the address) the way a fresh load handles it.
    const routed = () => (looksLikeLink(location.hash) ? location.reload() : route(app));
    // A phone drops its sockets in the background; coming back is when to dial again.
    const woke = () => document.visibilityState === "visible" && (app.retry(), void app.refresh());
    const poll = setInterval(() => document.visibilityState === "visible" && void app.refresh(), HOME_POLL_MS);
    addEventListener("hashchange", routed);
    addEventListener("online", woke);
    document.addEventListener("visibilitychange", woke);
    return () => {
      clearInterval(poll);
      removeEventListener("hashchange", routed);
      removeEventListener("online", woke);
      document.removeEventListener("visibilitychange", woke);
    };
  }, [paired]);
  // After a screen changes, focus goes to its heading so a screen reader says where it is.
  useEffect(() => document.querySelector<HTMLElement>("h1")?.focus(), [paired, state.open?.lane]);
  if (!paired) return <PairScreen state={state} app={app} />;
  return (
    <>
      <Banner state={state} app={app} />
      {state.open ? <LaneScreen state={state} app={app} /> : <HomeScreen state={state} />}
    </>
  );
}

const scheme = location.protocol === "https:" ? "wss" : "ws";
const begin = (pairing: Start["pairing"]) =>
  start(pairing, {
    dial: (r) => new WebSocket(`${scheme}://${location.host}/d/${r}`) as unknown as Socket,
    ask: (input, init) => fetch(input, init),
    keep: (kept) => save(localStorage, kept),
    deviceName: deviceName(),
  });

/** Asked before a link for another computer replaces the one this phone is paired with. */
function Replace({ from, to, choose }: { from: Pairing; to: Pairing; choose(pairing: Pairing): void }) {
  return (
    <main class="pair">
      <p class="brand">Oya Factory</p>
      <h1 tabIndex={-1}>This phone is already paired with {from.name}.</h1>
      <p class="dim">This link pairs it with a different computer{to.name === from.name ? " that uses the same name" : `, called ${to.name}`}. Only do that if you just scanned the code on a computer of yours.</p>
      <div class="stack">
        <button class="wide primary" onClick={() => choose(from)}>Keep {from.name}</button>
        <button class="wide" onClick={() => choose(to)}>Pair with the other computer</button>
      </div>
    </main>
  );
}

function Root({ first }: { first: Start }) {
  const [asking, setAsking] = useState(first.instead);
  const [app, setApp] = useState<Controller | undefined>(() => (first.instead ? undefined : begin(first.pairing)));
  if (asking) return <Replace from={first.pairing as Pairing} to={asking} choose={(pairing) => (setAsking(undefined), setApp(begin(pairing)))} />;
  return app ? <App app={app} /> : null;
}

render(<Root first={starting()} />, document.getElementById("app")!);
