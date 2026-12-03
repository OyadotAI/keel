// Pairing a phone: what the gateway says, and the few actions Settings › Devices takes on it.
// The gateway (`keel gateway`) is one process for the whole app, so nothing here is per project.
import { useCallback, useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { openUrl } from "@tauri-apps/plugin-opener";
import { del, get, post, type Endpoint } from "./api";

/** `relay` is "4G": through the relay Oya runs. Offered only when the gateway reports one. */
export type Reach = "off" | "relay" | "tailscale" | "lan";
/** `relay`: paired through 4G, and so unreachable on Wi-Fi or Tailscale; the reverse when false. */
/** `confirm`: paired through 4G and not yet confirmed here; the code to compare with the phone's. */
export interface Device { id: string; name: string; issued: string; relay?: boolean; confirm?: string | null }
/** The Oya account 4G is paid through. `error` is why the last sign-in ended without one. */
export interface Account { state: "signed-out" | "signing-in" | "signed-in"; email?: string | null; error?: "timed-out" | "mismatch" | "failed" | "keychain" | null }
/** The connection out to the relay. `reason` says why it refused: `no-plan`, `signed-out`, or `unchecked` when the plan could not be asked about. */
export interface RelayState { state: "idle" | "connecting" | "connected" | "reconnecting" | "refused"; reason?: string | null }
/** The gateway's answer to every call: where it listens, why it cannot, and who is paired. */
export interface GatewayView { version: number; port: number; usual: number; reach: Reach; listening: string | null; why: string | null; pending: boolean; relay?: RelayState | null; account?: Account | null; devices: Device[] }
/** A pairing code while it can still be redeemed. */
/** `code` is the six digits to type; through 4G there are none, and `url` is the link instead. */
export interface Code { code?: string | null; address: string; svg: string; url: string; until: number; known: string[]; version: number }
interface Begun { code?: string | null; expires_in: number; address: string; svg: string; url: string; version: number }

export interface DevicesState {
  view?: GatewayView;
  /** The gateway could not be reached at all. */
  error?: string;
  /** The last action failed; the reach and the list are still what the gateway last said. */
  failed?: string;
  code?: Code;
  /** The code on screen stopped being redeemable: it ran out, or wrong guesses used it up. */
  ended?: "expired" | "used";
  /** The phone that just paired, by name. */
  paired?: string;
  busy?: boolean;
  /** Seconds left on the code. */
  left: number;
  /** The device a revoke is being confirmed for. */
  revoking?: Device;
}
export interface DevicesActions {
  retry(): void;
  setReach(reach: Reach): void;
  pair(): void;
  cancel(): void;
  askRevoke(device?: Device): void;
  revoke(device: Device): void;
  /** The person compared the two codes: this is their phone. */
  confirm(device: Device): void;
  /** Open oyabrowser.com in the person's browser to sign in; the view says how it went. */
  signIn(): void;
  cancelSignIn(): void;
  /** Forget the account on this computer. Paired phones stay paired. */
  signOut(): void;
  /** Ask about the plan again now, for someone back from the billing page. */
  checkPlan(): void;
  openBilling(): void;
}

/** Where a plan is bought or changed. */
export const BILLING = "https://oyabrowser.com/dashboard/billing";

/** What the account row can offer. */
export type AccountAction = "sign-in" | "cancel" | "sign-out" | "billing" | "check";
export interface AccountLine { text: string; tone: "muted" | "warn" | "error"; actions: AccountAction[] }

const SIGN_IN_FAILED: Record<NonNullable<Account["error"]>, string> = {
  "timed-out": "Sign-in wasn’t finished in 5 minutes. Nothing changed.",
  mismatch: "Sign-in failed: the reply from oyabrowser.com didn’t match this request. Try again.",
  failed: "Sign-in failed. Check this computer’s internet connection and try again.",
  keychain: "Signed in, but this computer has no keychain to keep the key in, so nothing was saved. Install a secret service (GNOME Keyring or KWallet), then sign in again.",
};

/** The account, as one sentence and what can be done about it. Shown on 4G, and whenever signed
 *  in, so signing out never needs the reach changed first. */
export function accountLine(view: GatewayView): AccountLine | undefined {
  const account = view.account;
  if (!account || (view.reach !== "relay" && account.state !== "signed-in")) return undefined;
  if (account.state === "signing-in") return { tone: "muted", text: "Waiting for you to sign in in your browser…", actions: ["cancel"] };
  if (account.state === "signed-out") {
    if (account.error) return { tone: "error", text: SIGN_IN_FAILED[account.error], actions: ["sign-in"] };
    return { tone: "warn", text: `Sign in to Oya to use 4G.${view.devices.some((d) => d.relay) ? " Paired phones can’t connect until you do." : ""}`, actions: ["sign-in"] };
  }
  const who = account.email ?? "this Oya account";
  const refused = view.reach === "relay" && view.relay?.state === "refused" ? view.relay.reason : undefined;
  // The relay would not take the key: it was replaced or removed on oyabrowser.com.
  if (refused === "signed-out") return { tone: "warn", text: "This computer was signed out of Oya. Sign in again to use 4G. Paired phones stay paired.", actions: ["sign-in"] };
  if (refused === "unchecked") return { tone: "warn", text: "Couldn’t check your plan: oyabrowser.com didn’t answer. Trying again…", actions: ["check", "sign-out"] };
  if (refused) return { tone: "warn", text: `4G is paused: ${who} isn’t on a paid plan. Paired phones can’t connect.`, actions: ["billing", "check", "sign-out"] };
  return { tone: "muted", text: `Signed in as ${who}.`, actions: ["sign-out"] };
}

/** Whether a pairing code could be redeemed by nobody: 4G with no account, or no paid plan. */
export function cannotPair(view: GatewayView): boolean {
  if (view.reach !== "relay" || !view.account) return false;
  const reason = view.relay?.state === "refused" ? view.relay.reason : undefined;
  return view.account.state !== "signed-in" || reason === "no-plan" || reason === "signed-out";
}

const SECOND = 1000;
const MINUTE = 60;

/** `482913` as `482 913`: two groups are read aloud and typed more reliably than six digits. */
export const spaced = (code: string) => `${code.slice(0, 3)} ${code.slice(3)}`;

/** Seconds as `m:ss`. */
export const clock = (seconds: number) => `${Math.floor(seconds / MINUTE)}:${String(seconds % MINUTE).padStart(2, "0")}`;

/** When a device was paired, from the unix seconds the daemon stores. */
export const pairedOn = (issued: string) => new Date(Number(issued) * SECOND).toLocaleDateString();

/** What 4G is doing, as one sentence. `warn` when it is not working and nothing here can fix it. */
export function relayLine(view: GatewayView): { text: string; warn?: boolean } | undefined {
  if (view.reach !== "relay" || !view.relay) return undefined;
  const { state, reason } = view.relay;
  // The account row says these, with what to do about them.
  if (view.account && (state === "refused" || view.account.state !== "signed-in")) return undefined;
  if (state === "refused") return { warn: true, text: reason === "signed-out" ? "Sign in to Oya to use 4G." : "4G is paused: this Oya account isn’t on a paid plan. Paired phones can’t connect." };
  if (state === "reconnecting") return { warn: true, text: "Can’t reach Oya. Reconnecting… Paired phones can’t connect until it’s back." };
  if (state === "connecting") return { text: "Connecting to Oya…" };
  if (state === "connected") return { text: view.devices.length ? "Connected through Oya. This computer must be awake." : "Connected. Waiting for a phone." };
  return { text: "Not connected. Oya Factory connects when you pair a phone." };
}

/** A phone paired one way cannot be reached the other: it holds an address, or the relay's, not both. */
export function mustPairAgain(view: GatewayView): string | undefined {
  if (view.reach === "off") return undefined;
  const overRelay = view.reach === "relay";
  if (!view.devices.some((d) => !!d.relay !== overRelay)) return undefined;
  return overRelay ? "Phones paired before must pair again to use 4G." : "Phones paired over 4G must pair again to use this.";
}

/** The one sentence under the reach choice, or nothing when the choice itself says it. */
export function statusLine(view: GatewayView): string | undefined {
  if (view.reach === "relay") return undefined;
  if (view.reach === "off") return view.devices.length ? "Paired phones can’t connect while this is off." : undefined;
  if (view.why) return undefined;
  if (view.listening) return `Listening on ${view.listening}. This computer must be awake.`;
  return "Not listening. The port opens when you pair a phone.";
}

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** How often, and how many times, the section looks for the gateway again after losing it. An
 *  update stops the gateway and the app starts it again, and the app restarts one that died
 *  (`gateway.rs`, `LOOK`); either is seconds, and neither is worth an error on screen. */
const RECONNECT_MS = 1000;
const RECONNECTS = 15;

/** Run `work` until it ends without throwing or `keep()` turns false, waiting between tries. A
 *  try that got somewhere (`progressed`) earns a fresh set of retries; the last failure is thrown. */
export async function persisting(work: (progressed: () => void) => Promise<void>, keep: () => boolean, tries = RECONNECTS, wait = RECONNECT_MS): Promise<void> {
  for (let left = tries; ; left--) {
    try {
      return await work(() => (left = tries + 1));
    } catch (e) {
      if (!keep() || left <= 1) throw e;
      await new Promise((resolve) => setTimeout(resolve, wait));
      if (!keep()) return;
    }
  }
}

/** Follows the gateway for as long as the section is on screen: one held request, not a poll.
 *  Losing it reads as "Checking…" while it comes back, and as an error only if it does not. */
function useGateway(attempt: number) {
  const [ep, setEp] = useState<Endpoint>();
  const [view, setView] = useState<GatewayView>();
  const [error, setError] = useState<string>();
  useEffect(() => {
    let live = true;
    const follow = async (progressed: () => void) => {
      // Asked each time: a gateway started again has a new port and a new token.
      const endpoint = await invoke<Endpoint>("gateway").catch((e) => { setView(undefined); throw e; });
      if (!live) return;
      setEp(endpoint);
      let next = await get<GatewayView>(endpoint, "/api/gateway").catch((e) => { setView(undefined); throw e; });
      progressed();
      while (live) {
        setView(next);
        setError(undefined);
        next = await get<GatewayView>(endpoint, "/api/gateway", { after: next.version }).catch((e) => { setView(undefined); throw e; });
      }
    };
    void persisting(follow, () => live).catch((e) => { if (live) setError(message(e)); });
    return () => { live = false; };
  }, [attempt]);
  return { ep, view, setView, error };
}

/** Counts a code down, and says when it ran out. */
function useCountdown(code: Code | undefined, expire: () => void) {
  const [left, setLeft] = useState(0);
  useEffect(() => {
    if (!code) return;
    const tick = () => {
      const seconds = Math.max(0, Math.ceil((code.until - Date.now()) / SECOND));
      setLeft(seconds);
      if (seconds === 0) expire();
    };
    tick();
    const timer = setInterval(tick, SECOND);
    return () => clearInterval(timer);
  }, [code, expire]);
  return left;
}

/** Everything Settings › Devices shows and does. */
export function useDevices(): [DevicesState, DevicesActions] {
  const [attempt, setAttempt] = useState(0);
  const { ep, view, setView, error } = useGateway(attempt);
  const [code, setCode] = useState<Code>();
  const [ended, setEnded] = useState<DevicesState["ended"]>();
  const [paired, setPaired] = useState<string>();
  const [failed, setFailed] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [revoking, setRevoking] = useState<Device>();
  const left = useCountdown(code, useCallback(() => { setCode(undefined); setEnded("expired"); }, []));

  // A device the code did not know about is the phone that just redeemed it.
  useEffect(() => {
    const fresh = code && view?.devices.find((d) => !code.known.includes(d.id));
    // One that still needs confirming is not paired yet; its own dialog takes over from here.
    if (fresh) { setCode(undefined); if (!fresh.confirm) setPaired(fresh.name); }
    // A view from after the code was minted that has nothing pending: five wrong guesses.
    else if (code && view && view.version > code.version && !view.pending) { setCode(undefined); setEnded("used"); }
  }, [view, code]);

  // Back from the billing page: ask about the plan again without being asked to.
  const refused = view?.relay?.state === "refused" && view.account?.state === "signed-in";
  useEffect(() => {
    if (!ep || !refused) return;
    const check = () => void post<GatewayView>(ep, "/api/account/check").then(setView, () => undefined);
    window.addEventListener("focus", check);
    return () => window.removeEventListener("focus", check);
  }, [ep, refused, setView]);

  // A code nobody can see must not stay redeemable: leaving Settings cancels it.
  useEffect(() => () => { if (ep && code) void del(ep, "/api/pair/begin").catch(() => undefined); }, [ep, code]);

  const run = useCallback(async (work: (ep: Endpoint) => Promise<void>, failure: (reason: string) => string) => {
    if (!ep) return;
    setBusy(true); setFailed(undefined);
    try { await work(ep); } catch (e) { setFailed(failure(message(e))); } finally { setBusy(false); }
  }, [ep]);

  const actions: DevicesActions = {
    retry: () => setAttempt((n) => n + 1),
    setReach: (reach) => void run(async (ep) => setView(await post<GatewayView>(ep, "/api/reach", { reach })), (r) => r),
    pair: () => void run(async (ep) => {
      setEnded(undefined); setPaired(undefined);
      const begun = await post<Begun>(ep, "/api/pair/begin");
      setCode({ ...begun, until: Date.now() + begun.expires_in * SECOND, known: view?.devices.map((d) => d.id) ?? [] });
    }, (r) => r),
    cancel: () => {
      const showing = code;
      setCode(undefined); setEnded(undefined);
      if (showing) void run(async (ep) => setView(await del<GatewayView>(ep, "/api/pair/begin")), (r) => r);
    },
    askRevoke: setRevoking,
    signIn: () => void run(async (ep) => setView(await post<GatewayView>(ep, "/api/account/sign-in")), (r) => `Couldn’t start signing in. ${r}`),
    cancelSignIn: () => void run(async (ep) => setView(await del<GatewayView>(ep, "/api/account/sign-in")), (r) => r),
    signOut: () => void run(async (ep) => setView(await del<GatewayView>(ep, "/api/account")), (r) => `Couldn’t sign out. ${r}`),
    checkPlan: () => void run(async (ep) => setView(await post<GatewayView>(ep, "/api/account/check")), (r) => r),
    openBilling: () => void openUrl(BILLING),
    confirm: (device) => void run(async (ep) => { setView(await post<GatewayView>(ep, `/api/pair/devices/${device.id}/confirm`)); setPaired(device.name); }, (r) => `Couldn’t confirm ${device.name}. ${r}`),
    revoke: (device) => {
      setRevoking(undefined);
      void run(async (ep) => setView(await del<GatewayView>(ep, `/api/pair/devices/${device.id}`)), (r) => `Couldn’t revoke ${device.name}. ${r} It still has access.`);
    },
  };
  return [{ view, error, failed, code, ended, paired, busy, left, revoking }, actions];
}
