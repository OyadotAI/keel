// Settings › Devices: choose how phones reach this computer, pair one by QR code, revoke one.
// The phone gets everything the window has, so every sentence here says what is being granted.
import { useState } from "react";
import { Banner, Dialog } from "../kit";
import { accountLine, cannotPair, clock, mustPairAgain, pairedOn, relayLine, spaced, statusLine, useDevices, type AccountAction, type Code, type Device, type DevicesActions, type DevicesState, type GatewayView, type Reach } from "../../devices";
import "../BrowserPreference.css";
import "./Devices.css";

const RELAY = { reach: "relay", title: "4G", detail: "Works on any network, mobile data or Wi-Fi. End-to-end encrypted through Oya. Nothing to install. Needs a paid Oya plan." } as const;
const COPIED_FOR = 2000;
const REACHES: { reach: Reach; title: string; detail: string }[] = [
  { reach: "off", title: "Off", detail: "Nothing outside this computer can connect." },
  { reach: "tailscale", title: "Tailscale", detail: "Encrypted. Works anywhere both devices are signed in to your tailnet." },
  { reach: "lan", title: "This Wi-Fi", detail: "Not encrypted. Anyone on this network can read what passes, including your code and commands. If this computer’s address changes, pair again." },
];

/** The section, following the gateway while it is on screen. */
export function Devices() {
  const [state, actions] = useDevices();
  return <DevicesView state={state} actions={actions} />;
}

/** Drawn from state alone, so every state can be rendered and read without a gateway. */
export function DevicesView({ state, actions }: { state: DevicesState; actions: DevicesActions }) {
  const { view } = state;
  return <section className="settings-section devices">
    <h2>Phones</h2>
    <p className="muted">Use Oya Factory from your phone’s browser: pair it here, and there is nothing to install on the phone.</p>
    {state.error && <><Banner tone="error">Couldn’t load devices. {state.error}</Banner><button onClick={actions.retry}>Try again</button></>}
    {!view && !state.error && <p className="muted">Checking…</p>}
    {view && !state.error && <Reachable view={view} state={state} actions={actions} />}
    {state.code && <PairingDialog code={state.code} left={state.left} cancel={actions.cancel} />}
    {state.ended && <EndedDialog how={state.ended} again={actions.pair} close={actions.cancel} />}
    {view && !state.error && <Confirming view={view} state={state} actions={actions} />}
    {state.revoking && view && <RevokeDialog device={state.revoking} last={view.devices.length === 1} actions={actions} />}
  </section>;
}

function Reachable({ view, state, actions }: { view: GatewayView; state: DevicesState; actions: DevicesActions }) {
  const status = statusLine(view);
  const relay = relayLine(view);
  const again = mustPairAgain(view);
  const off = view.reach === "off";
  const overRelay = view.reach === "relay";
  const blocked = cannotPair(view);
  // 4G is drawn only by a gateway that has a relay to dial; without one this is today's list.
  const reaches = view.relay ? [REACHES[0], RELAY, ...REACHES.slice(1)] : REACHES;
  return <>
    <div className="browser-choice" role="radiogroup" aria-label="How phones reach this computer">
      {reaches.map(({ reach, title, detail }) => <label key={reach}>
        <input type="radio" name="phone-reach" checked={view.reach === reach} disabled={state.busy} onChange={() => actions.setReach(reach)} />{" "}
        <strong>{title}</strong>{reach === "relay" && <> <small className="pill" title="Needs an Oya account on a paid plan">Premium</small></>}<span>{detail}</span>
      </label>)}
    </div>
    <AccountRow view={view} state={state} actions={actions} />
    {view.why && <><Banner tone="error">{view.why}</Banner><button disabled={state.busy} onClick={() => actions.setReach(view.reach)}>Try again</button></>}
    {status && <p className="muted">{status}</p>}
    {relay && (relay.warn ? <Banner tone="warn">{relay.text}</Banner> : <p className="muted">{relay.text}</p>)}
    {again && <p className="muted">{again}</p>}
    {!overRelay && view.port !== view.usual && <p className="muted">Port {view.usual} was in use, so this is on {view.port}.</p>}
    {state.failed && <Banner tone="error">{state.failed}</Banner>}
    <div className="pair-row">
      <button className={view.devices.length || blocked ? undefined : "primary"} disabled={off || blocked || state.busy} onClick={actions.pair}>{view.devices.length ? "Pair another phone" : "Pair a phone"}</button>
      {off && <span className="muted">Choose {view.relay ? "4G, " : ""}Tailscale or This Wi-Fi first.</span>}
      {!off && !overRelay && !view.devices.length && <span className="muted">Your system may ask to allow incoming connections. Allow it, or the phone can’t connect.</span>}
    </div>
    {state.paired && <Banner>Paired {state.paired}.</Banner>}
    <h3>Paired phones</h3>
    {view.devices.length === 0 && <p className="muted">No phones paired.</p>}
    <ul className="rules device-list" aria-busy={state.busy}>
      {view.devices.map((d) => <li key={d.id}>
        <span><strong className="device-name" title={d.name}>{d.name}</strong><span className="device-when">{d.confirm ? "Waiting for you to confirm" : `Paired ${pairedOn(d.issued)}`}</span></span>
        <button className="link" disabled={state.busy} onClick={() => actions.askRevoke(d)}>Revoke</button>
      </li>)}
    </ul>
  </>;
}

/** The Oya account 4G is paid through: one sentence, and what can be done about it. */
function AccountRow({ view, state, actions }: { view: GatewayView; state: DevicesState; actions: DevicesActions }) {
  const line = accountLine(view);
  if (!line) return null;
  const BUTTONS: Record<AccountAction, { label: string; run: () => void; className?: string }> = {
    "sign-in": { label: "Sign in to Oya", run: actions.signIn, className: "primary" },
    cancel: { label: "Cancel", run: actions.cancelSignIn },
    billing: { label: "Open billing", run: actions.openBilling },
    check: { label: "Check again", run: actions.checkPlan },
    "sign-out": { label: "Sign out", run: actions.signOut, className: "link" },
  };
  return <div className="pair-row account-row">
    {line.tone === "muted" ? <span className="muted device-name" title={line.text}>{line.text}</span> : <Banner tone={line.tone}>{line.text}</Banner>}
    {line.actions.map((action) => <button key={action} className={BUTTONS[action].className} disabled={state.busy} onClick={BUTTONS[action].run}>{BUTTONS[action].label}</button>)}
  </div>;
}

function PairingDialog({ code, left, cancel }: { code: Code; left: number; cancel: () => void }) {
  const digits = code.code;
  return <Dialog title="Pair a phone" onClose={cancel}>
    <p>This phone gets full control of Oya Factory, including running commands on this computer.</p>
    <div className="pairing">
      <img src={`data:image/svg+xml;utf8,${encodeURIComponent(code.svg)}`} alt="Pairing QR code" />
      <div>
        {digits && <div className="pairing-code" aria-label={`Pairing code ${digits.split("").join(" ")}`}>{spaced(digits)}</div>}
        <p className="pairing-detail">Expires in {clock(left)}</p>
        <p className="pairing-detail">{code.address}</p>
        {!digits && <CopyLink url={code.url} />}
      </div>
    </div>
    {digits
      ? <p>Scan with your phone’s camera. It opens in the phone’s browser; there is nothing to install. The phone must be on the same {code.address.startsWith("100.") ? "tailnet" : "network"} as this computer.</p>
      : <p>Scan with your phone’s camera, or copy the link and open it on your phone. It opens in the phone’s browser; there is nothing to install.</p>}
    <div className="actions"><button onClick={cancel}>Cancel</button></div>
  </Dialog>;
}

/** A phone paired through 4G waits here: it can do nothing until the person says it is theirs. */
function Confirming({ view, state, actions }: { view: GatewayView; state: DevicesState; actions: DevicesActions }) {
  const waiting = view.devices.find((d) => d.confirm);
  // One question at a time: not over the code that is still showing, or a revoke being asked.
  if (!waiting?.confirm || state.code || state.revoking) return null;
  const reject = () => actions.revoke(waiting);
  return <Dialog title="Is this your phone?" onClose={reject}>
    <p><strong>{waiting.name}</strong> wants full control of Oya Factory, including running commands on this computer.</p>
    <div className="pairing-code" aria-label={`Confirmation code ${waiting.confirm.split("").join(" ")}`}>{spaced(waiting.confirm)}</div>
    <p>Your phone shows a code too. Confirm only if it shows this one: a different code, or none, means this is not your phone.</p>
    <div className="actions">
      <button className="primary" disabled={state.busy} onClick={() => actions.confirm(waiting)}>The codes match</button>
      <button className="danger" disabled={state.busy} onClick={reject}>Not my phone</button>
    </div>
  </Dialog>;
}

/** For a phone that cannot scan: the link itself. It carries the pairing secret, so it is copied, never shown. */
function CopyLink({ url }: { url: string }) {
  const [copied, setCopied] = useState(false);
  const [failed, setFailed] = useState(false);
  const copy = () => void navigator.clipboard.writeText(url).then(
    () => { setFailed(false); setCopied(true); setTimeout(() => setCopied(false), COPIED_FOR); },
    () => setFailed(true),
  );
  return <button onClick={copy} aria-live="polite">{failed ? "Copy failed" : copied ? "Copied" : "Copy link"}</button>;
}

const ENDED = {
  expired: "This code expired. Nothing was paired.",
  used: "This code was used up by wrong attempts. Nothing was paired.",
};

function EndedDialog({ how, again, close }: { how: keyof typeof ENDED; again: () => void; close: () => void }) {
  return <Dialog title="Pair a phone" onClose={close}>
    <p role="status">{ENDED[how]}</p>
    <div className="actions"><button className="primary" onClick={again}>New code</button><button onClick={close}>Close</button></div>
  </Dialog>;
}

function RevokeDialog({ device, last, actions }: { device: Device; last: boolean; actions: DevicesActions }) {
  const close = () => actions.askRevoke(undefined);
  return <Dialog title={`Revoke ${device.name}?`} tone="danger" onClose={close}>
    <p>It loses access at once. To use it again, pair it again.</p>
    {last && <p>This is the only paired phone, so Oya Factory stops listening.</p>}
    <div className="actions"><button className="danger" onClick={() => actions.revoke(device)}>Revoke</button><button onClick={close}>Cancel</button></div>
  </Dialog>;
}
