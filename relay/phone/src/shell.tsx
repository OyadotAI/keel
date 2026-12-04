// What the browser page and the phone app share above the controller: the screens, the banner,
// routing by the address's fragment, and the question asked before a link replaces a pairing.
// Each entry (`main.tsx` for the browser, `app.tsx` for the app) says only how it reaches the
// computer and where a pairing comes from.
import { AppTile } from "./icons";
import type { ComponentChildren } from "preact";
import { useEffect, useState } from "preact/hooks";
import { HOME_POLL_MS, readOnly, typed, type Controller, type State } from "./controller";
import { HomeScreen } from "./home";
import { LaneScreen } from "./lane";
import { looksLikeLink, type Pairing, type Start } from "./link";
import { PairScreen } from "./pair";
import { useStore } from "./store";
import { STILL_TRYING_MS, STOPPED } from "./words";

const LANE = /^#lane\/([^/]+)\/(.+)$/;

/** What the phone calls itself in Settings › Devices on the computer. */
export function deviceName(): string {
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
  // A terminal lane has no draft to keep: only the computer types into it.
  const lane = state.open && state.projects?.find((p) => p.id === state.open!.project)?.lanes.find((l) => l.id === state.open!.lane);
  const drafting = !lane || !readOnly(lane) || typed(lane);
  return (
    <div class="banner" role="status">
      Reconnecting…{drafting && " your draft is saved."}{long && ` Still trying. Check that ${name} is awake.`} <button class="link" onClick={app.retry}>Try now</button>
    </div>
  );
}

/** `homeNotice` is what only one entry has to say on the home screen (the app's notifications
 *  line). It comes in as a prop so this file, which the browser page builds too, imports
 *  nothing native. */
export function App({ app, homeNotice }: { app: Controller; homeNotice?: ComponentChildren }) {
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
      {state.open ? <LaneScreen state={state} app={app} /> : <HomeScreen state={state} notice={homeNotice} />}
    </>
  );
}


/** Asked before a link for another computer replaces the one this phone is paired with. */
export function Replace({ from, to, choose }: { from: Pairing; to: Pairing; choose(pairing: Pairing): void }) {
  return (
    <main class="pair">
      <AppTile />
      <div class="pair-body">
        <h1 tabIndex={-1}>This phone is already paired with {from.name}.</h1>
        <p class="dim">This link pairs it with a different computer{to.name === from.name ? " that uses the same name" : `, called ${to.name}`}. Only do that if you just scanned the code on a computer of yours.</p>
      </div>
      <div class="pair-actions">
        <button class="wide primary" onClick={() => choose(from)}>Keep {from.name}</button>
        <button class="wide" onClick={() => choose(to)}>Pair with the other computer</button>
      </div>
    </main>
  );
}

/** Start the controller for `first`, or ask first when a link would replace a pairing. */
export function Root({ first, begin }: { first: Start; begin(pairing: Start["pairing"]): Controller }) {
  const [asking, setAsking] = useState(first.instead);
  const [app, setApp] = useState<Controller | undefined>(() => (first.instead ? undefined : begin(first.pairing)));
  if (asking) return <Replace from={first.pairing as Pairing} to={asking} choose={(pairing) => (setAsking(undefined), setApp(begin(pairing)))} />;
  return app ? <App app={app} /> : null;
}
