// The phone app's entry (`mobile/`): the same screens as the browser page, a pairing that comes
// from the camera or the clipboard rather than the address bar, Wi-Fi and Tailscale through the
// app's native code (`native.ts`), and 4G through the relay the link named.
import { AppTile, Icon, Spinner } from "./icons";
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
  start: { title: "Pair this phone with your computer", body: "", alert: false },
  notOurs: { title: "This isn’t an Oya Factory code.", body: "Scan the one under Pair a phone on your computer.", alert: true },
  notALink: { title: "The copied text isn’t a pairing link.", body: "On your computer, choose Pair a phone, then Copy link.", alert: true },
  failed: { title: "Couldn’t reach your computer.", body: "Check that this phone is on the same network, or scan a new code.", alert: true },
  noCamera: { title: "Camera access is off.", body: "Turn on Camera for Oya Factory in Settings, or choose Copy link on your computer and paste it here.", alert: true },
} as const;

/** The camera, asked for the first time if need be. False when the person said no. */
async function camera(): Promise<boolean> {
  const now = await checkPermissions();
  if (now === "granted") return true;
  return (await requestPermissions()) === "granted";
}

/** Nothing paired yet: the person scans the code on the computer, or pastes its link. */
function Unpaired({ use, said: first = "start" }: { use(pairing: Pairing): void; said?: keyof typeof SAID }) {
  const [said, setSaid] = useState<keyof typeof SAID>(first);
  const [scanning, setScanning] = useState(false);
  const scanCode = async () => {
    setScanning(true);
    try {
      if (!(await camera().catch(() => false))) return setSaid("noCamera");
      const scanned = await scan({ windowed: false, formats: [Format.QRCode] }).catch(() => undefined);
      if (!scanned) return;
      const pairing = parseLink(scanned.content);
      if (pairing) use(pairing);
      else setSaid("notOurs");
    } finally {
      setScanning(false);
    }
  };
  // A field to paste into, not a clipboard read: iOS asks before a page reads the clipboard,
  // and in the app's web view that read never answered. Pasting into a field needs no asking.
  const [pasting, setPasting] = useState(false);
  const typed = (text: string) => {
    if (!text.trim()) return;
    const pairing = parseLink(text);
    if (pairing) use(pairing);
    else setSaid("notALink");
  };
  const { title, body, alert } = SAID[said];
  return (
    <main class="pair">
      <AppTile />
      <div class="pair-body" role={alert ? "alert" : "status"}>
        <h1 tabIndex={-1}>{title}</h1>
        {body && <p class="dim">{body}</p>}
        {said === "start" && (
          <ol class="steps">
            <li><span class="badge"><Icon name="laptop" size={22} /></span><span><b>Open Oya Factory</b><span class="dim">On the computer your lanes run on.</span></span></li>
            <li><span class="badge"><Icon name="link" size={22} /></span><span><b>Choose Pair a phone</b><span class="dim">It shows a code for this phone.</span></span></li>
            <li><span class="badge"><Icon name="scan" size={22} /></span><span><b>Scan the code</b><span class="dim">Then confirm on the computer.</span></span></li>
          </ol>
        )}
      </div>
      <div class="pair-actions">
        {said === "noCamera" ? (
          <button class="wide primary" onClick={() => void openAppSettings()}>Open Settings</button>
        ) : (
          <button class="wide primary" disabled={scanning} onClick={() => void scanCode()}>{scanning ? "Opening Camera…" : <><Icon name="scan" size={20} />Scan Code</>}</button>
        )}
        {pasting ? (
          <>
            <input
              class="field"
              aria-label="Pairing link"
              placeholder="Paste the link here"
              autoFocus
              autoCapitalize="off"
              autoCorrect="off"
              spellcheck={false}
              onInput={(e) => typed((e.target as HTMLInputElement).value)}
            />
            <button class="link" onClick={() => setPasting(false)}>Cancel</button>
          </>
        ) : (
          <button class="link" onClick={() => setPasting(true)}>Paste a Link Instead</button>
        )}
      </div>
    </main>
  );
}

/** Between a scan and the first screen: never blank, and never for good. */
function Connecting() {
  return (
    <main class="pair">
      <AppTile />
      <p class="pair-body connecting" role="status"><Spinner />Connecting to your computer…</p>
    </main>
  );
}

const ASKED = "oya-factory.notifications-asked";

/** Asked once on the home screen, as a line rather than a sheet: whether to be told when a lane
 *  needs you. "denied" is the phone's own setting saying no, which only Settings can change. */
function Notifications({ app }: { app: Controller }) {
  const paired = useStore(app.store, (s) => s.pair.kind === "paired");
  const [now, setNow] = useState(() => localStorage.getItem(ASKED));
  const keep = (value: string) => (localStorage.setItem(ASKED, value), setNow(value));
  const turnOn = () => {
    keep("on");
    void invoke<{ platform: string; token: string; sandbox: boolean }>("plugin:oya|register")
      .then((push) => app.notifyAt(push))
      .catch(() => keep("denied"));
  };
  if (!paired) return null;
  if (now === null)
    return (
      <div class="notice">
        <span class="tile"><Icon name="bell" size={18} /></span>
        <p class="notice-text"><b>Notifications</b><span>Know when a lane needs you.</span></p>
        <button class="on" onClick={turnOn}>Turn On</button>
        <button class="x" aria-label="Dismiss" onClick={() => keep("off")}><Icon name="close" size={14} /></button>
      </div>
    );
  // Off is never for good: dismissed or refused, the way back stays one tap away.
  if (now === "denied")
    return <p class="denied">Notifications are off in Settings. <button class="link" onClick={() => void openAppSettings()}>Open Settings</button> <button class="link" onClick={turnOn}>Try Again</button></p>;
  if (now === "off") return <p class="denied">Notifications are off. <button class="link" onClick={turnOn}>Turn On</button></p>;
  return null;
}

/** A tapped notification opens its lane. */
function openFromNotifications() {
  void addPluginListener<{ project: string; lane: string }>("oya", "opened", ({ project, lane }) => {
    location.hash = `#lane/${project}/${encodeURIComponent(lane)}`;
  }).catch(() => undefined);
}

let probed = false;
let opening = false;

function AppRoot() {
  const [kept] = useState(() => load(localStorage));
  const [app, setApp] = useState<Controller>();
  const [instead, setInstead] = useState<Pairing>();
  const [starting, setStarting] = useState(false);
  const [failed, setFailed] = useState(false);
  const go = (pairing: Pairing) => {
    setStarting(true);
    setFailed(false);
    // A computer that cannot be reached goes back to the first screen and says so.
    void begin(pairing).then(setApp, () => (setStarting(false), setFailed(true)));
  };
  const use = (pairing: Pairing) => {
    if (kept?.confirmed && pairing.r !== kept.r && !(pairing.direct && kept.direct && pairing.address === kept.address)) return setInstead(pairing);
    go(pairing);
  };
  if (!app && !starting && !failed && kept) use(kept);
  // A development build may be handed a link at launch, and says what this webview offers.
  if (!app && !starting && !kept && !probed) {
    probed = true;
    void invoke("debug_log", { text: `secure=${isSecureContext} subtle=${!!globalThis.crypto?.subtle} origin=${location.origin}` }).catch(() => undefined);
    void invoke<string | null>("debug_link").then((link) => {
      const pairing = link ? parseLink(link) : undefined;
      if (pairing) use(pairing);
    }).catch(() => undefined);
  }
  if (instead && kept) return <Replace from={kept} to={instead} choose={(pairing) => (setInstead(undefined), go(pairing))} />;
  if (app && !opening) {
    opening = true;
    // A development build may be told a lane to open once the computer has listed it.
    void invoke<string | null>("debug_open").then((lane) => {
      if (!lane) return;
      const stop = app.store.subscribe(() => {
        const project = app.store.get().projects?.find((p) => p.lanes.some((l) => l.id === lane));
        if (!project) return;
        stop();
        location.hash = `#lane/${project.id}/${encodeURIComponent(lane)}`;
        void invoke<string | null>("debug_say").then((words) => words && say(words)).catch(() => undefined);
      });
    }).catch(() => undefined);
  }
  if (app) return <App app={app} homeNotice={<Notifications app={app} />} />;
  return starting ? <Connecting /> : <Unpaired use={use} said={failed ? "failed" : "start"} />;
}

/** A development build's `--say`: types into the lane's own field and presses its own Send,
 *  once the lane has drawn them, so the path under test is the one a thumb takes. */
function say(words: string, tries = 40) {
  const field = document.querySelector<HTMLTextAreaElement>(".compose textarea");
  if (!field || field.disabled) return void (tries && setTimeout(() => say(words, tries - 1), 250));
  field.value = words;
  field.dispatchEvent(new Event("input", { bubbles: true }));
  setTimeout(() => document.querySelector<HTMLButtonElement>(".compose .go.send")?.click(), 300);
}

openFromNotifications();
render(<AppRoot />, document.getElementById("app")!);
