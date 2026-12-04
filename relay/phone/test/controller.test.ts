// The page's behaviour end to end against a pretend computer: pairing and its confirmation,
// a removed phone, a lane's turn, sending, and the cards that hold a turn.
import { afterEach, expect, test } from "vitest";
import { closedBecause, laneState, start, waiting, type Controller, type LaneInfo, type Open, type Project } from "../src/controller";
import { EMPTY, type Pending } from "../src/fold";
import type { Pairing } from "../src/link";
import { desk, type Asked, type Desk, type Reply } from "./desk";

const LANE: LaneInfo = { id: "lane-1", title: "Checkout", agent: "agent-b", interface: "chat", session: "s-1", known: true, isolated: false, elsewhere: false, running: false, model: "m" };
const SECRET = "ab".repeat(16);
let app: Controller | undefined;
afterEach(() => app?.close());

interface World {
  confirmed: boolean;
  redeem: Reply;
  busy: boolean;
  steer: Reply;
  cards: unknown[];
  lane?: Partial<LaneInfo>;
}

function routes(world: World) {
  return (asked: Asked): Reply => {
    const path = asked.path.split("?")[0];
    if (path === "/api/pair/complete") return world.redeem;
    if (!world.confirmed) return { status: 401, text: "Not paired." };
    if (path === "/api/projects") return { json: [{ id: "p1", name: "storefront" }] };
    if (path === "/p/p1/api/lanes" && (world as { broken?: boolean }).broken) return { status: 502, text: "That project is not open." };
    if (path === "/p/p1/api/lanes") return { json: [{ ...LANE, ...world.lane, running: world.busy }] };
    if (path === "/p/p1/api/approve/open") return { json: world.cards };
    if (path === "/p/p1/api/chat/events" || path === "/p/p1/api/events" || path === "/p/p1/api/session/tail") return { events: true };
    if (path === "/p/p1/api/chat/control" && (asked.body as { method: string }).method === "steer") return world.steer;
    if (path === "/p/p1/api/approve/answer" && (world as { late?: boolean }).late) return { json: { ok: false } };
    return { json: { ok: true, accepted: true, running: true, stopped: true } };
  };
}

async function begin(pairing: Partial<Pairing>, change: Partial<World> = {}) {
  const world: World = { confirmed: true, redeem: { json: { token: "tok", device_id: "d" } }, busy: false, steer: { json: { ok: true } }, cards: [], ...change };
  const far: Desk = await desk(routes(world));
  let kept: Pairing | undefined;
  let clock = 1000;
  app = start({ r: far.rendezvous, k: far.pin, name: "Studio Mac", ...pairing }, {
    dial: () => far.dial(),
    keep: (next) => (kept = next),
    deviceName: "Phone",
    now: () => clock,
    uuid: () => "submission-1",
    pause: () => new Promise((resolve) => setTimeout(resolve, 5)),
  });
  const state = () => app!.store.get();
  return { world, far, state, kept: () => kept, later: (ms: number) => (clock += ms), app };
}

const record = (seq: number, event: string, data: unknown) => ({ seq, event, data });

test("a redeemed link shows its code and waits; confirming on the computer lets the phone in", async () => {
  const { world, far, state, kept } = await begin({ secret: SECRET }, { confirmed: false });
  await far.until(() => state().pair.kind === "waiting");
  const pair = state().pair as { code: string };
  expect(pair.code).toMatch(/^\d{6}$/);
  expect(far.asked[0]).toMatchObject({ path: "/api/pair/complete", body: { code: SECRET, device_name: "Phone" } });
  expect(kept()).toMatchObject({ token: "tok", code: pair.code });
  expect(kept()!.secret).toBeUndefined();
  world.confirmed = true;
  await far.until(() => state().pair.kind === "paired" && state().projects);
  expect(kept()).toMatchObject({ confirmed: true });
  expect(state().projects![0]).toMatchObject({ name: "storefront", lanes: [{ id: "lane-1" }] });
  expect(far.asked.find((a) => a.path === "/api/projects")!.headers).toContainEqual(["authorization", "Bearer tok"]);
});

test("a reload while waiting shows the code that was shown, not a new session's", async () => {
  const { far, state } = await begin({ token: "tok", code: "123456", since: 1000 }, { confirmed: false });
  await far.until(() => state().pair.kind === "waiting");
  expect(state().pair).toEqual({ kind: "waiting", code: "123456" });
  expect(far.asked.some((a) => a.path === "/api/pair/complete")).toBe(false);
});

test("a link someone already used still shows this phone's code, and nothing is kept", async () => {
  const { far, state, kept } = await begin({ secret: SECRET }, { redeem: { status: 403, text: "That code is wrong, expired or used." } });
  await far.until(() => state().pair.kind === "used");
  expect((state().pair as { code: string }).code).toMatch(/^\d{6}$/);
  expect(kept()).toBeUndefined();
});

test("a link the computer refuses does not cost the phone anything it had kept", async () => {
  const { far, state, kept } = await begin({ secret: SECRET }, { redeem: { status: 500, text: "no" } });
  await far.until(() => state().pair.kind === "used");
  // `keep` was never called: whatever was stored before this link is still there.
  expect(kept()).toBeUndefined();
  expect(far.dials).toBe(1);
});

test("nobody confirming in two minutes ends the pairing", async () => {
  const { far, state, kept, later } = await begin({ token: "tok", code: "123456", since: 1000 }, { confirmed: false });
  await far.until(() => state().pair.kind === "waiting");
  later(121_000);
  await far.until(() => state().pair.kind === "timeout");
  expect(kept()).toBeUndefined();
});

test("a phone removed on the computer is told so and forgets the pairing", async () => {
  const { world, far, state, kept, app } = await begin({ token: "tok", confirmed: true });
  await far.until(() => state().projects);
  world.confirmed = false;
  await app.refresh();
  expect(state().pair.kind).toBe("revoked");
  expect(kept()).toBeUndefined();
  expect(state().projects).toBeUndefined();
});

test("a lane's journal is followed, and resumed after the last record when the connection drops", async () => {
  const { far, state, app } = await begin({ token: "tok", confirmed: true });
  await far.until(() => state().projects);
  app.open("p1", "lane-1");
  await far.until(() => far.asked.some((a) => a.path.startsWith("/p/p1/api/chat/events")));
  const first = far.asked.find((a) => a.path.startsWith("/p/p1/api/chat/events"))!.path;
  expect(first).toContain("lane=lane-1&after=0&provider=agent-b&session=s-1");
  await far.push("/p/p1/api/chat/events", "record", record(1, "accepted", { id: "x" }));
  await far.push("/p/p1/api/chat/events", "record", record(2, "turn", [{ turn: null, op: "open", prompt: "Run the tests" }]));
  await far.push("/p/p1/api/chat/events", "caught-up", { running: true });
  await far.until(() => state().open?.view.loaded);
  expect(state().open!.view).toMatchObject({ cursor: 2, running: true });
  expect(state().open!.view.conv.turns[0].prompt).toBe("Run the tests");
  far.drop(1006);
  await far.until(() => far.asked.filter((a) => a.path.startsWith("/p/p1/api/chat/events")).length === 2);
  expect(far.asked.findLast((a) => a.path.startsWith("/p/p1/api/chat/events"))!.path).toContain("after=2");
  expect(state().open!.view.conv.turns).toHaveLength(1);
});

test("a message is sent as the window would send it, once", async () => {
  const { far, state, app } = await begin({ token: "tok", confirmed: true });
  await far.until(() => state().projects);
  app.open("p1", "lane-1");
  await far.until(() => state().open);
  expect(await app.send("Run the tests")).toBe(true);
  const sent = far.asked.find((a) => a.path === "/p/p1/api/chat/send")!;
  expect(sent.body).toEqual({ id: "submission-1", lane: "lane-1", prompt: "Run the tests", mode: "acceptEdits", provider: "agent-b", session: "s-1", model: "m", auto_commit: true });
  expect(await app.send("   ")).toBe(false);
});

test("words typed while a turn runs join it, and when they cannot the page says so and keeps them", async () => {
  const { world, far, state, app } = await begin({ token: "tok", confirmed: true }, { busy: true });
  await far.until(() => state().projects);
  app.open("p1", "lane-1");
  await far.push("/p/p1/api/chat/events", "caught-up", { running: true }).then(() => far.until(() => far.asked.some((a) => a.path.startsWith("/p/p1/api/chat/events"))));
  await far.push("/p/p1/api/chat/events", "caught-up", { running: true });
  await far.until(() => state().open?.view.running);
  expect(await app.send("also lint")).toBe(true);
  expect(far.asked.findLast((a) => a.path === "/p/p1/api/chat/control")!.body).toEqual({ lane: "lane-1", method: "steer", prompt: "also lint" });
  world.steer = { status: 404, text: "No runtime." };
  expect(await app.send("and format")).toBe(false);
  expect(state().open!.failed).toBe("Not sent. Wait for this turn, or stop it.");
  expect(far.asked.some((a) => a.path === "/p/p1/api/chat/send")).toBe(false);
});

test("a card appears when the computer says one is waiting, and each kind is answered its own way", async () => {
  const { world, far, state, app } = await begin({ token: "tok", confirmed: true });
  await far.until(() => state().projects);
  app.open("p1", "lane-1");
  await far.until(() => far.asked.some((a) => a.path === "/p/p1/api/events"));
  const permission = { id: "c1", lane: "lane-1", tool: "Bash", command: "rm -rf build", input: {}, session_id: "s-1" };
  world.cards = [permission];
  await far.push("/p/p1/api/events", "pending", { lane: "lane-1" });
  await far.until(() => state().open?.cards.length === 1);
  await app.answer(state().open!.cards[0], "allow");
  expect(far.asked.findLast((a) => a.path === "/p/p1/api/approve/answer")!.body).toEqual({ id: "c1", decision: "allow", session: "s-1", rules: [], scope: "once", answer: "" });
  expect(state().open!.cards).toEqual([]);
  await app.answer({ ...permission, id: "c2" }, "deny");
  expect((far.asked.findLast((a) => a.path === "/p/p1/api/approve/answer")!.body as { decision: string }).decision).toBe("deny");
  await app.answer({ ...permission, id: "q1", tool: "AskUserQuestion" }, { answers: { "Which one?": "The first" } });
  expect(far.asked.findLast((a) => a.path === "/p/p1/api/approve/answer")!.body).toMatchObject({ id: "q1", decision: "deny", scope: "session", answer: "Which one?: The first" });
  await app.answer({ ...permission, id: "r1", provider: "agent-b" }, "accept");
  expect(far.asked.findLast((a) => a.path === "/p/p1/api/chat/control")!.body).toEqual({ lane: "lane-1", method: "answer", id: "r1", answer: { decision: "accept", content: null } });
  await app.answer({ ...permission, id: "r2", provider: "agent-b" }, { answers: { q: "a" } });
  expect((far.asked.findLast((a) => a.path === "/p/p1/api/chat/control")!.body as { answer: unknown }).answer).toEqual({ answers: { q: "a" } });
});

test("a lane in a project the computer did not list is not opened", async () => {
  const { far, state, app } = await begin({ token: "tok", confirmed: true });
  await far.until(() => state().projects);
  app.open("../../api", "lane-1");
  expect(state().open).toBeUndefined();
});

test("an answer nobody was waiting for is said, not dropped in silence", async () => {
  const { world, far, state, app } = await begin({ token: "tok", confirmed: true });
  await far.until(() => state().projects);
  app.open("p1", "lane-1");
  await far.until(() => state().open);
  const card = { id: "gone", lane: "lane-1", tool: "Bash", command: "ls", input: {}, session_id: "s-1" };
  await app.answer(card, "allow");
  expect(state().open!.failed).toBeUndefined();
  (world as unknown as { late: boolean }).late = true;
  await app.answer(card, "allow");
  expect(state().open!.failed).toContain("already answered");
});

test("a failed read keeps the lanes that were known", async () => {
  const { world, far, state, app } = await begin({ token: "tok", confirmed: true });
  await far.until(() => state().projects?.[0].lanes.length === 1);
  (world as unknown as { broken: boolean }).broken = true;
  await app.refresh();
  expect(state().projects![0].lanes).toHaveLength(1);
});

test("stop is asked of the lane's turn", async () => {
  const { far, state, app } = await begin({ token: "tok", confirmed: true });
  await far.until(() => state().projects);
  app.open("p1", "lane-1");
  await app.stop();
  expect(far.asked.findLast((a) => a.method === "POST")!.path).toBe("/p/p1/api/chat/stop?lane=lane-1");
});

test("a lane a phone cannot open says which reason it is", () => {
  expect(closedBecause(LANE)).toBeUndefined();
  expect(closedBecause({ ...LANE, isolated: true })).toContain("Not started");
  expect(closedBecause({ ...LANE, isolated: true, wt: "feature" })).toBeUndefined();
  // A terminal or outside lane opens when the window follows its transcript, and says so when not.
  expect(closedBecause({ ...LANE, interface: "terminal", follows: true })).toBeUndefined();
  expect(closedBecause({ ...LANE, interface: "terminal", follows: false })).toContain("Nothing to show yet");
  expect(closedBecause({ ...LANE, elsewhere: true, follows: true })).toBeUndefined();
  expect(closedBecause({ ...LANE, elsewhere: true })).toContain("Nothing to show yet");
});

const TERMINAL = { agent: "agent-c", interface: "terminal", wt: "fix", follows: true };

test("a terminal lane follows its transcript as a reader, from the start on every connect", async () => {
  const { far, state, app } = await begin({ token: "tok", confirmed: true }, { lane: TERMINAL });
  await far.until(() => state().projects);
  app.open("p1", "lane-1");
  const tails = () => far.asked.filter((a) => a.path.startsWith("/p/p1/api/session/tail"));
  await far.until(() => tails().length === 1);
  expect(tails()[0].path).toBe("/p/p1/api/session/tail?id=s-1&agent=agent-c&ops=1&from=0&reader=1&wt=fix");
  expect(far.asked.some((a) => a.path.startsWith("/p/p1/api/chat/events"))).toBe(false);
  await far.push("/p/p1/api/session/tail", "turn", [{ turn: "u1", op: "open", prompt: "Fix the flaky test" }]);
  await far.push("/p/p1/api/session/tail", "caught-up", 120);
  await far.push("/p/p1/api/session/tail", "observation", { running: true });
  await far.until(() => state().open?.view.running);
  expect(state().open!.view.loaded).toBe(true);
  far.drop(1006);
  await far.until(() => tails().length === 2);
  expect(tails()[1].path).toContain("from=0");
  // The replay replaces what was drawn rather than adding to it.
  await far.push("/p/p1/api/session/tail", "turn", [{ turn: "u1", op: "open", prompt: "Fix the flaky test" }]);
  await far.until(() => state().open!.view.conv.turns.length === 1 && tails().length === 2);
  await far.push("/p/p1/api/session/tail", "ended", "gone");
  await far.until(() => !state().open!.view.running);
});

test("a terminal lane is typed into on the computer's terminal, never sent a turn or stopped", async () => {
  const { far, state, app } = await begin({ token: "tok", confirmed: true }, { lane: TERMINAL });
  await far.until(() => state().projects);
  app.open("p1", "lane-1");
  await far.until(() => state().open);
  expect(await app.send("also lint")).toBe(true);
  await app.stop();
  const posts = far.asked.filter((a) => a.method === "POST");
  expect(posts).toEqual([expect.objectContaining({ path: "/p/p1/api/term/send", body: { lane: "lane-1", text: "also lint" } })]);
});

test("a lane running outside the app is not typed into from the phone", async () => {
  const { far, state, app } = await begin({ token: "tok", confirmed: true }, { lane: { elsewhere: true, follows: true } });
  await far.until(() => state().projects);
  app.open("p1", "lane-1");
  await far.until(() => state().open);
  expect(await app.send("also lint")).toBe(false);
  expect(far.asked.some((a) => a.method === "POST")).toBe(false);
});

test("a terminal agent asking in its own terminal reads as needing the person, and only for its lane", async () => {
  const { far, state, app } = await begin({ token: "tok", confirmed: true }, { lane: TERMINAL });
  await far.until(() => state().projects);
  app.open("p1", "lane-1");
  await far.until(() => far.asked.some((a) => a.path === "/p/p1/api/events"));
  await far.push("/p/p1/api/events", "terminal.attention", { data: { lane: "lane-1", attention: { id: "a1", kind: "permission" }, revision: 1 } });
  await far.until(() => state().open?.asking);
  expect(laneState(undefined, undefined, state().open)).toBe("needs");
  await far.push("/p/p1/api/events", "terminal.attention", { data: { lane: "other", attention: null, revision: 2 } });
  expect(state().open?.asking).toBe(true);
  await far.push("/p/p1/api/events", "terminal.attention.snapshot", { data: { revision: 3, lanes: {} } });
  await far.until(() => state().open?.asking === false);
});

test("with no pairing the page says how to get one, and a broken link says so", () => {
  const seams = { dial: () => { throw new Error("dialled"); }, keep: () => undefined, deviceName: "Phone" };
  expect(start(undefined, seams).store.get().pair.kind).toBe("none");
  expect(start("bad", seams).store.get().pair.kind).toBe("bad");
});

const card = (id: string): Pending => ({ id, lane: "lane-1", tool: "Bash", command: "ls", input: null, session_id: "s-1" });
const opened = (change: Partial<Open> = {}, view: Partial<Open["view"]> = {}): Open => ({ project: "p1", lane: "lane-1", view: { ...EMPTY, ...view }, cards: [], sending: false, ...change });
const PROJECT: Project = { id: "p1", name: "storefront", lanes: [LANE], needs: [] };

test("a card waiting beats a lane working, on every screen", () => {
  expect(laneState({ ...PROJECT, needs: ["lane-1"] }, { ...LANE, running: true })).toBe("needs");
  expect(laneState(PROJECT, { ...LANE, running: true })).toBe("working");
  expect(laneState(PROJECT, LANE)).toBe("idle");
  expect(laneState(PROJECT, LANE, opened({ cards: [card("c1")] }, { running: true }))).toBe("needs");
  expect(laneState(PROJECT, LANE, opened({}, { running: true }))).toBe("working");
});

test("the open lane reads its own cards, not the polled list", () => {
  // Answered on this phone a moment ago: the list still names the lane until the next poll.
  expect(laneState({ ...PROJECT, needs: ["lane-1"] }, LANE, opened())).toBe("idle");
});

test("a card asked both ways is waiting once", () => {
  expect(waiting(opened({ cards: [card("c1")] }, { asked: [card("c1"), card("c2")] })).map((c) => c.id)).toEqual(["c1", "c2"]);
});
