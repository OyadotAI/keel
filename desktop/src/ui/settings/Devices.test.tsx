// Settings › Devices says what is open, to whom, and why not — in every state it can be in.
import { expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { DevicesView } from "./Devices";
import { accountLine, cannotPair, clock, mustPairAgain, relayLine, spaced, statusLine, type DevicesActions, type DevicesState, type GatewayView } from "../../devices";

const actions: DevicesActions = { retry() {}, setReach() {}, pair() {}, cancel() {}, askRevoke() {}, revoke() {}, confirm() {}, signIn() {}, cancelSignIn() {}, signOut() {}, checkPlan() {}, openBilling() {} };
const closed: GatewayView = { version: 1, port: 7787, usual: 7787, reach: "off", listening: null, why: null, pending: false, devices: [] };
const phone = { id: "a1", name: "Mo’s iPhone", issued: "1796000000" };
const draw = (state: Partial<DevicesState>) => renderToStaticMarkup(<DevicesView state={{ left: 0, ...state }} actions={actions} />);

it("says what pairing is for, in every state", () => {
  for (const state of [{}, { view: closed }, { error: "refused" }]) expect(draw(state)).toContain("from your phone’s browser");
});

it("offers nothing to pair with while the reach is off, and says why", () => {
  const html = draw({ view: closed });
  expect(html).toMatch(/<button class="primary" disabled="">Pair a phone<\/button>/);
  expect(html).toContain("Choose Tailscale or This Wi-Fi first.");
  expect(html).toContain("No phones paired.");
});

it("warns that Wi-Fi is not encrypted before it is chosen", () => {
  expect(draw({ view: closed })).toContain("<strong>This Wi-Fi</strong><span>Not encrypted.");
});

it("says the port is closed until a phone is paired, and where it listens once one is", () => {
  expect(draw({ view: { ...closed, reach: "tailscale" } })).toContain("Not listening. The port opens when you pair a phone.");
  const open = draw({ view: { ...closed, reach: "tailscale", listening: "100.64.0.7:7787", devices: [phone] } });
  expect(open).toContain("Listening on 100.64.0.7:7787. This computer must be awake.");
  expect(open).toContain("Pair another phone");
  expect(open).toContain("Mo’s iPhone");
  expect(open).toContain(">Revoke</button>");
});

it("says a paired phone cannot connect while the reach is off", () => {
  expect(statusLine({ ...closed, devices: [phone] })).toBe("Paired phones can’t connect while this is off.");
  expect(statusLine(closed)).toBeUndefined();
});

it("gives each dead end its own sentence and a way to try again", () => {
  const why = "Tailscale isn’t running or signed in on this computer. Start it, then try again.";
  const html = draw({ view: { ...closed, reach: "tailscale", why, devices: [phone] } });
  expect(html).toContain(why);
  expect(html).toContain("Try again");
  expect(html).not.toContain("Not listening.");
});

it("shows the port in use when the usual one was taken", () => {
  expect(draw({ view: { ...closed, port: 51234 } })).toContain("Port 7787 was in use, so this is on 51234.");
});

it("shows the code, its countdown and what the phone is being given", () => {
  const html = draw({ view: { ...closed, reach: "lan" }, left: 107, code: { code: "482913", address: "192.168.1.4:7787", svg: "<svg></svg>", url: "keel://pair?v=1", until: 0, known: [], version: 1 } });
  expect(html).toContain("482 913");
  expect(html).toContain("Expires in 1:47");
  expect(html).toContain("full control of Oya Factory, including running commands on this computer");
  expect(html).toContain('alt="Pairing QR code"');
  expect(html).toContain("data:image/svg+xml");
  expect(html).toContain("Scan with your phone’s camera");
  expect(html).toContain("same network as this computer");
});

it("says a code expired rather than leaving a dead one on screen", () => {
  const html = draw({ view: { ...closed, reach: "lan" }, ended: "expired" });
  expect(html).toContain("This code expired. Nothing was paired.");
  expect(html).toContain("New code");
  expect(html).not.toContain("Expires in");
  const used = draw({ view: { ...closed, reach: "lan" }, ended: "used" });
  expect(used).toContain("used up by wrong attempts");
  expect(used).toContain("New code");
});

it("names the phone that paired, and the one a revoke failed for", () => {
  expect(draw({ view: { ...closed, reach: "lan", devices: [phone] }, paired: "Mo’s iPhone" })).toContain("Paired Mo’s iPhone.");
  const failed = draw({ view: { ...closed, reach: "lan", devices: [phone] }, failed: "Couldn’t revoke Mo’s iPhone. No such device. It still has access." });
  expect(failed).toContain("It still has access.");
  expect(failed).toContain(">Revoke</button>");
});

it("asks before revoking, and says when it is the last phone", () => {
  const html = draw({ view: { ...closed, reach: "lan", devices: [phone] }, revoking: phone });
  expect(html).toContain("Revoke Mo’s iPhone?");
  expect(html).toContain("This is the only paired phone, so Oya Factory stops listening.");
});

it("hides the list when the gateway cannot be reached, rather than showing it empty", () => {
  const html = draw({ error: "The phone gateway did not start." });
  expect(html).toContain("Couldn’t load devices. The phone gateway did not start.");
  expect(html).not.toContain("No phones paired.");
});

it("draws no 4G at all for a gateway with no relay: a release build today", () => {
  for (const view of [closed, { ...closed, relay: null }, { ...closed, reach: "lan" as const }]) {
    const html = draw({ view });
    expect(html).not.toContain("4G");
    expect(html).not.toContain("Premium");
  }
  expect(draw({ view: closed })).toContain("Choose Tailscale or This Wi-Fi first.");
});

it("offers 4G second, marked Premium, when the gateway has a relay", () => {
  const html = draw({ view: { ...closed, relay: { state: "idle" } } });
  expect(html).toContain('<strong>4G</strong> <small class="pill" title="Needs an Oya account on a paid plan">Premium</small><span>Works on any network');
  expect(html.indexOf("<strong>Off</strong>")).toBeLessThan(html.indexOf("<strong>4G</strong>"));
  expect(html.indexOf("<strong>4G</strong>")).toBeLessThan(html.indexOf("<strong>Tailscale</strong>"));
  expect(html).toContain("Choose 4G, Tailscale or This Wi-Fi first.");
});

it("says what the relay connection is doing, and warns only when it is not working", () => {
  const on = (relay: GatewayView["relay"], devices = [] as GatewayView["devices"]) => relayLine({ ...closed, reach: "relay", relay, devices });
  expect(on({ state: "idle" })).toEqual({ text: "Not connected. Oya Factory connects when you pair a phone." });
  expect(on({ state: "connecting" })?.text).toBe("Connecting to Oya…");
  expect(on({ state: "connected" })?.text).toBe("Connected. Waiting for a phone.");
  expect(on({ state: "connected" }, [{ ...phone, relay: true }])?.text).toBe("Connected through Oya. This computer must be awake.");
  expect(on({ state: "reconnecting" })).toMatchObject({ warn: true });
  expect(on({ state: "refused", reason: "no-plan" })?.text).toContain("isn’t on a paid plan");
  expect(on({ state: "refused", reason: "signed-out" })?.text).toBe("Sign in to Oya to use 4G.");
  expect(relayLine({ ...closed, reach: "lan", relay: { state: "idle" } })).toBeUndefined();
});

it("on 4G promises no port and no firewall prompt, and stops pairing while the plan refuses", () => {
  const html = draw({ view: { ...closed, reach: "relay", port: 51234, relay: { state: "connected" } } });
  expect(html).toContain("Connected. Waiting for a phone.");
  expect(html).not.toContain("allow incoming connections");
  expect(html).not.toContain("was in use");
  expect(html).not.toContain("Not listening.");
  // Refused says so, and Pair stays available: pressing it asks the relay again at once.
  const refused = draw({ view: { ...closed, reach: "relay", relay: { state: "refused", reason: "no-plan" } } });
  expect(refused).toContain(">Pair a phone</button>");
  expect(refused).not.toMatch(/disabled="">Pair a phone/);
  expect(refused).toContain("4G is paused");
});

it("shows a link to copy instead of digits when pairing through 4G", () => {
  const html = draw({ view: { ...closed, reach: "relay", relay: { state: "connected" } }, left: 90, code: { code: null, address: "Any network, through Oya", svg: "<svg></svg>", url: "https://relay.example/pair#v=2&s=secret", until: 0, known: [], version: 1 } });
  expect(html).toContain("Copy link");
  expect(html).toContain("Any network, through Oya");
  expect(html).toContain("Scan with your phone’s camera");
  expect(html).not.toContain("pairing-code");
  // The link carries the pairing secret: copied, never printed.
  expect(html).not.toContain("s=secret");
});

it("asks whether a phone paired over 4G is yours, showing the code to compare", () => {
  const waiting = { ...phone, relay: true, confirm: "482913" };
  const html = draw({ view: { ...closed, reach: "relay", relay: { state: "connected" }, devices: [waiting] } });
  expect(html).toContain("Is this your phone?");
  expect(html).toContain("482 913");
  expect(html).toContain("The codes match");
  expect(html).toContain("Not my phone");
  expect(html).toContain("Waiting for you to confirm");
  expect(html).not.toContain("Paired Mo’s iPhone.");
  // Not while the pairing code is still on screen: one question at a time.
  const showing = draw({ view: { ...closed, reach: "relay", relay: { state: "connected" }, devices: [waiting] }, code: { code: null, address: "", svg: "", url: "", until: 0, known: [], version: 1 } });
  expect(showing).not.toContain("Is this your phone?");
});

it("says which phones must pair again when the reach changes kind", () => {
  expect(mustPairAgain({ ...closed, reach: "relay", relay: { state: "connected" }, devices: [phone] })).toBe("Phones paired before must pair again to use 4G.");
  expect(mustPairAgain({ ...closed, reach: "lan", devices: [{ ...phone, relay: true }] })).toBe("Phones paired over 4G must pair again to use this.");
  expect(mustPairAgain({ ...closed, reach: "lan", devices: [phone] })).toBeUndefined();
  expect(mustPairAgain({ ...closed, devices: [{ ...phone, relay: true }] })).toBeUndefined();
});

it("formats the code and the clock", () => {
  expect(spaced("000042")).toBe("000 042");
  expect(clock(120)).toBe("2:00");
  expect(clock(7)).toBe("0:07");
});

const on4g: GatewayView = { ...closed, reach: "relay", relay: { state: "idle" }, account: { state: "signed-out" } };

it("asks for a sign-in on 4G, and says what it costs phones already paired", () => {
  expect(accountLine(on4g)).toEqual({ tone: "warn", text: "Sign in to Oya to use 4G.", actions: ["sign-in"] });
  expect(accountLine({ ...on4g, devices: [{ ...phone, relay: true }] })?.text).toBe("Sign in to Oya to use 4G. Paired phones can’t connect until you do.");
  const html = draw({ view: on4g });
  expect(html).toContain('<button class="primary">Sign in to Oya</button>');
  // A code nobody could redeem is not offered, and Pair gives up being the primary action.
  expect(html).toMatch(/<button disabled="">Pair a phone<\/button>/);
});

it("shows no account at all off 4G while signed out, and a way to sign out whenever signed in", () => {
  expect(accountLine({ ...on4g, reach: "lan" })).toBeUndefined();
  expect(accountLine(closed)).toBeUndefined();
  const elsewhere = accountLine({ ...on4g, reach: "lan", account: { state: "signed-in", email: "mo@example.test" } });
  expect(elsewhere).toEqual({ tone: "muted", text: "Signed in as mo@example.test.", actions: ["sign-out"] });
  expect(cannotPair({ ...on4g, reach: "lan" })).toBe(false);
});

it("says a sign-in is waiting on the browser, and lets it be cancelled", () => {
  const html = draw({ view: { ...on4g, account: { state: "signing-in" } } });
  expect(html).toContain("Waiting for you to sign in in your browser…");
  expect(html).toContain(">Cancel</button>");
  expect(html).not.toContain("Sign in to Oya</button>");
});

it("gives each way a sign-in ends its own sentence", () => {
  const ended = (error: NonNullable<GatewayView["account"]>["error"]) => accountLine({ ...on4g, account: { state: "signed-out", error } });
  expect(ended("timed-out")?.text).toContain("wasn’t finished in 5 minutes");
  expect(ended("mismatch")?.text).toContain("didn’t match this request");
  expect(ended("keychain")?.text).toContain("no keychain");
  expect(ended("failed")).toMatchObject({ tone: "error", actions: ["sign-in"] });
});

it("tells a plan that is not paid from one that could not be checked, and from a key that was removed", () => {
  const signedIn = { state: "signed-in", email: "mo@example.test" } as const;
  const refused = (reason: string) => ({ ...on4g, account: signedIn, relay: { state: "refused", reason } as const });
  expect(accountLine(refused("no-plan"))).toEqual({ tone: "warn", text: "4G is paused: mo@example.test isn’t on a paid plan. Paired phones can’t connect.", actions: ["billing", "check", "sign-out"] });
  expect(accountLine(refused("unchecked"))?.text).toBe("Couldn’t check your plan: oyabrowser.com didn’t answer. Trying again…");
  expect(accountLine(refused("unchecked"))?.actions).toEqual(["check", "sign-out"]);
  expect(accountLine(refused("signed-out"))?.text).toContain("was signed out of Oya");
  // An outage is not a reason to stop someone pairing; a missing plan is.
  expect(cannotPair(refused("unchecked"))).toBe(false);
  expect(cannotPair(refused("no-plan"))).toBe(true);
  expect(cannotPair(refused("signed-out"))).toBe(true);
  const html = draw({ view: refused("no-plan") });
  expect(html).toContain(">Open billing</button>");
  expect(html).toContain(">Check again</button>");
  // Said once, by the account row, not again by the relay line.
  expect(html.match(/4G is paused/g)).toHaveLength(1);
});

it("says who is signed in beside the connection, when all is well", () => {
  const html = draw({ view: { ...on4g, account: { state: "signed-in", email: "mo@example.test" }, relay: { state: "connected" } } });
  expect(html).toContain("Signed in as mo@example.test.");
  expect(html).toContain("Connected. Waiting for a phone.");
  expect(html).toContain('<button class="link">Sign out</button>');
  expect(html).toContain('<button class="primary">Pair a phone</button>');
});
