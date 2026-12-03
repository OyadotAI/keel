// The phone app's entry (`mobile/`): the same screens as the browser page, a pairing that comes
// from the camera or the clipboard rather than the address bar, Wi-Fi and Tailscale through the
// app's native code (`native.ts`), and 4G through the relay the link named.
import { render } from "preact";
import { useState } from "preact/hooks";
import { start, type Controller } from "./controller";
import { load, parseLink, RELAYS, save, type Pairing } from "./link";
import { nativeFetch, pairWith } from "./native";
import type { Socket } from "./session";
import { App, deviceName, Replace } from "./shell";
import { addPluginListener, invoke } from "@tauri-apps/api/core";
import { useStore } from "./store";
import { checkPermissions, Format, openAppSettings, requestPermissions, scan } from "@tauri-apps/plugin-barcode-scanner";

/** Start the controller for `pairing`, telling the app where the computer is first. */
async function begin(pairing: Pairing): Promise<Controller> {
  if (pairing.direct && pairing.address) await pairWith(pairing.address);
  const relay = pairing.relay ?? RELAYS[0];
  return start(pairing, {
    dial: (r) => new WebSocket(`wss://${relay}/d/${r}`) as unknown as Socket,
    ask: nativeFetch,
    keep: (kept) => save(localStorage, kept),
    deviceName: deviceName(),
  });
}

/** What the first screen says, by what just happened. */
const SAID = {
  start: { title: "Pair this phone from your computer.", body: "In Oya Factory on your computer, choose Pair a phone.", alert: false },
  notOurs: { title: "This isn’t an Oya Factory code.", body: "Scan the one under Pair a phone on your computer.", alert: true },
  notALink: { title: "The copied text isn’t a pairing link.", body: "On your computer, choose Pair a phone, then Copy link.", alert: true },
  noCamera: { title: "Camera access is off.", body: "Turn on Camera for Oya Factory in Settings, or choose Copy link on your computer and paste it here.", alert: true },
} as const;

/** The camera, asked for the first time if need be. False when the person said no. */
async function camera(): Promise<boolean> {
  const now = await checkPermissions();
  if (now === "granted") return true;
  return (await requestPermissions()) === "granted";
}

/** Nothing paired yet: the person scans the code on the computer, or pastes its link. */
function Unpaired({ use }: { use(pairing: Pairing): void }) {
  const [said, setSaid] = useState<keyof typeof SAID>("start");
  const scanCode = async () => {
    if (!(await camera().catch(() => false))) return setSaid("noCamera");
    const scanned = await scan({ windowed: false, formats: [Format.QRCode] }).catch(() => undefined);
    if (!scanned) return;
    const pairing = parseLink(scanned.content);
    if (pairing) use(pairing);
    else setSaid("notOurs");
  };
  const paste = async () => {
    const pairing = parseLink(await navigator.clipboard.readText().catch(() => ""));
    if (pairing) use(pairing);
    else setSaid("notALink");
  };
  const { title, body, alert } = SAID[said];
  return (
    <main class="pair">
      <p class="brand">Oya Factory</p>
      <div role={alert ? "alert" : "status"}>
        <h1 tabIndex={-1}>{title}</h1>
        <p class="dim">{body}</p>
      </div>
      <div class="stack">
        {said === "noCamera" ? (
          <button class="wide primary" onClick={() => void openAppSettings()}>Open Settings</button>
        ) : (
          <button class="wide primary" onClick={() => void scanCode()}>Scan code</button>
        )}
        <button class="wide" onClick={() => void paste()}>Paste link</button>
      </div>
    </main>
  );
}

const ASKED = "oya-factory.notifications-asked";

/** Asked once, after the first confirmed pairing: whether to be told when a lane needs you. */
function Notifications({ app }: { app: Controller }) {
  const paired = useStore(app.store, (s) => s.pair.kind === "paired");
  const [asked, setAsked] = useState(() => localStorage.getItem(ASKED) !== null);
  const [off, setOff] = useState(() => localStorage.getItem(ASKED) === "off");
  const answer = (on: boolean) => {
    localStorage.setItem(ASKED, on ? "on" : "off");
    setAsked(true);
    setOff(!on);
    if (!on) return;
    void invoke<{ platform: string; token: string; sandbox: boolean }>("plugin:oya|register")
      .then((push) => app.notifyAt(push))
      .catch(() => (localStorage.setItem(ASKED, "off"), setOff(true)));
  };
  if (!paired) return null;
  if (!asked)
    return (
      <section class="card" aria-labelledby="notify-title">
        <h2 id="notify-title" tabIndex={-1}>Get a notification when a lane needs you.</h2>
        <p class="dim">Oya Factory notifies you when a lane is waiting for an answer and when a turn ends. Notifications carry no prompt or file.</p>
        <div class="stack">
          <button class="wide primary" onClick={() => answer(true)}>Turn on notifications</button>
          <button class="wide" onClick={() => answer(false)}>Not now</button>
        </div>
      </section>
    );
  return off ? <p class="foot dim">Notifications are off. <button class="link" onClick={() => answer(true)}>Turn on</button></p> : null;
}

/** A tapped notification opens its lane. */
function openFromNotifications() {
  void addPluginListener<{ project: string; lane: string }>("oya", "opened", ({ project, lane }) => {
    location.hash = `#lane/${project}/${encodeURIComponent(lane)}`;
  }).catch(() => undefined);
}

let probed = false;

function AppRoot() {
  const [kept] = useState(() => load(localStorage));
  const [app, setApp] = useState<Controller>();
  const [instead, setInstead] = useState<Pairing>();
  const [starting, setStarting] = useState(false);
  const use = (pairing: Pairing) => {
    if (kept?.confirmed && pairing.r !== kept.r && !(pairing.direct && kept.direct && pairing.address === kept.address)) return setInstead(pairing);
    setStarting(true);
    void begin(pairing).then(setApp);
  };
  if (!app && !starting && kept) use(kept);
  // A development build may be handed a link at launch, and says what this webview offers.
  if (!app && !starting && !kept && !probed) {
    probed = true;
    void invoke("debug_log", { text: `secure=${isSecureContext} subtle=${!!globalThis.crypto?.subtle} origin=${location.origin}` }).catch(() => undefined);
    void invoke<string | null>("debug_link").then((link) => {
      const pairing = link ? parseLink(link) : undefined;
      if (pairing) use(pairing);
    }).catch(() => undefined);
  }
  if (instead && kept) return <Replace from={kept} to={instead} choose={(pairing) => (setInstead(undefined), setStarting(true), void begin(pairing).then(setApp))} />;
  if (app)
    return (
      <>
        <App app={app} />
        <Notifications app={app} />
      </>
    );
  return starting ? null : <Unpaired use={use} />;
}

openFromNotifications();
render(<AppRoot />, document.getElementById("app")!);
