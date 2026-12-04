// What the page does: pair, stay connected, list projects and lanes, follow one lane, and send
// what the person types or answers. The screens draw the store and call these; nothing here
// touches the document, so all of it runs under test with a pretend computer.
import { api, Refused, type Api } from "./api";
import { Connection, type Begun, type Status, type Transport } from "./connection";
import { Direct } from "./direct";
import { EMPTY, fold, followed, type LaneView, type Pending } from "./fold";
import { type Pairing } from "./link";
import { Cut, type Socket } from "./session";
import { create, type Store } from "./store";

/** How often an unconfirmed phone asks whether it has been confirmed. */
const CONFIRM_POLL_MS = 3000;
/** The computer drops a pairing nobody confirmed within this long. */
const CONFIRM_WITHIN_MS = 120_000;
/** How often the list of lanes is read while it is on screen. It also keeps the session in use. */
export const HOME_POLL_MS = 15_000;
/** The pause before a cut stream is opened again. */
const STREAM_RETRY_MS = 1000;
const NOT_FOUND = 404;
const CONFLICT = 409;
const UUID_BYTES = 16;
const HEX = 16;

export interface LaneInfo {
  id: string;
  title: string;
  agent: string;
  interface: string;
  session?: string;
  known: boolean;
  isolated: boolean;
  wt?: string;
  elsewhere: boolean;
  /** The window follows its transcript, so this phone can read it (`lane-publisher.ts`). */
  follows?: boolean;
  model?: string;
  effort?: string;
  running: boolean;
}

export interface Project {
  id: string;
  name: string;
  lanes: LaneInfo[];
  /** Lanes with a card waiting. */
  needs: string[];
}

/** Where pairing stands. `code` is the six digits both screens show. */
export type Pair =
  | { kind: "none" }
  | { kind: "bad" }
  | { kind: "connecting" }
  | { kind: "waiting"; code: string }
  | { kind: "used"; code: string }
  /** A code typed or scanned on the computer's own network that the computer would not take. */
  | { kind: "expired" }
  | { kind: "timeout" }
  | { kind: "revoked" }
  | { kind: "paired" };

export interface Open {
  project: string;
  lane: string;
  view: LaneView;
  /** Cards asked through the approval hook, read from the computer. */
  cards: Pending[];
  sending: boolean;
  /** Why the last send, stop or answer did not go through. */
  failed?: string;
  /** The agent in a terminal lane asked something in its own terminal, which only the computer can answer. */
  asking?: boolean;
}

export interface State {
  name: string;
  pair: Pair;
  status: Status;
  projects?: Project[];
  open?: Open;
}

/** A lane whose agent runs in a terminal, in Oya Factory or outside it. The phone follows its
 *  transcript and answers its cards; typing goes to the terminal, so only the computer types. */
export function readOnly(lane: LaneInfo): boolean {
  return lane.interface === "terminal" || lane.elsewhere;
}

/** A lane whose agent runs in a Keel terminal: the phone types into that terminal, as the
 *  person would at the computer, rather than starting a turn of its own. */
export function typed(lane: LaneInfo): boolean {
  return lane.interface === "terminal";
}

/** Why a lane cannot be opened on a phone; nothing when it can. */
export function closedBecause(lane: LaneInfo): string | undefined {
  if (lane.isolated && !lane.wt) return "Not started yet · send its first message on the computer";
  if (readOnly(lane) && !lane.follows) return "Nothing to show yet · start it on the computer";
  return undefined;
}

/** The cards holding the open lane: the hook's and the agent's own questions, once each. */
export function waiting(open: Open): Pending[] {
  return [...open.cards, ...open.view.asked.filter((asked) => !open.cards.some((card) => card.id === asked.id))];
}

/** What a lane is doing, in the one word the home row, the header and the composer all use.
 *  The open lane reads its own cards, which clear the moment one is answered; the polled
 *  `needs` would say "Needs you" for up to a poll after that. */
/** Whether a `terminal.attention` event (one lane's) or its snapshot (every lane's) says this
 *  lane's agent is waiting on a prompt in its own terminal: one that never reaches the card queue. */
function asking(event: { event: string; data: string }, laneId: string): boolean | undefined {
  try {
    const d = JSON.parse(event.data)?.data;
    if (event.event === "terminal.attention") return d?.lane === laneId ? !!d.attention : undefined;
    return !!d?.lanes?.[laneId];
  } catch {
    return undefined;
  }
}

export function laneState(project: Project | undefined, lane: LaneInfo | undefined, open?: Open): "needs" | "working" | "idle" {
  if (open) return waiting(open).length || open.asking ? "needs" : open.view.running ? "working" : "idle";
  if (lane && project?.needs.includes(lane.id)) return "needs";
  return lane?.running ? "working" : "idle";
}

interface Seams {
  /** Open a socket to rendezvous `r` on the relay. */
  dial(r: string): Socket;
  /** `fetch` against the computer that served this page, for a pairing made on its own network. */
  ask?: typeof fetch;
  /** Keep the pairing, or forget it. */
  keep(pairing: Pairing | undefined): void;
  deviceName: string;
  now?(): number;
  uuid?(): string;
  /** Wait this long; a test waits less. */
  pause?(ms: number): Promise<void>;
}

export interface Controller {
  store: Store<State>;
  retry(): void;
  /** Forget this computer: the stored pairing goes, and the connection with it. */
  forget(): void;
  /** Tell the computer where to notify this phone: the app's push token. */
  notifyAt(push: { platform: string; token: string; sandbox: boolean } | undefined): Promise<boolean>;
  refresh(): Promise<void>;
  open(project: string, lane: string): void;
  leave(): void;
  send(text: string): Promise<boolean>;
  stop(): Promise<void>;
  answer(card: Pending, choice: unknown): Promise<void>;
  /** Stop every timer and stream: the page is going away (tests). */
  close(): void;
}

/** A random id. `crypto.randomUUID` exists only on a secure page, and a page served over the
 *  local network is not one; random bytes are there either way. */
function uuid(): string {
  if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
  const hex = [...crypto.getRandomValues(new Uint8Array(UUID_BYTES))].map((b) => b.toString(HEX).padStart(2, "0")).join("");
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join("-");
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const said = (why: unknown, otherwise: string) => (why instanceof Refused && why.message ? why.message : otherwise);

/** Start the page's logic for `pairing`; `undefined` and `"bad"` are the two ways to have none. */
export function start(pairing: Pairing | "bad" | undefined, seams: Seams): Controller {
  const now = seams.now ?? Date.now;
  const pause = seams.pause ?? sleep;
  const store = create<State>({ name: "", pair: { kind: "none" }, status: { kind: "stopped", why: "offline" } });
  if (!pairing || pairing === "bad") {
    store.set({ pair: { kind: pairing ? "bad" : "none" } });
    const nothing = async () => undefined;
    return { store, retry() {}, forget() {}, notifyAt: async () => false, refresh: nothing, open() {}, leave() {}, send: async () => false, stop: nothing, answer: nothing, close() {} };
  }
  let kept: Pairing = pairing;
  let over = false;
  /** Bumped whenever the open lane changes, so a stream for the last one stops folding. */
  let watching = 0;
  let stops: (() => void)[] = [];
  let confirming = false;
  const keep = (next: Pairing | undefined) => {
    if (next) kept = next;
    seams.keep(next);
  };
  const heard = { now, changed: (status: Status) => store.set({ status }), began: (session: Begun) => void began(session) };
  const connection: Transport = kept.direct
    ? new Direct({ ...heard, ask: seams.ask ?? ((input, init) => fetch(input, init)) })
    : new Connection({ ...heard, dial: () => seams.dial(kept.r), r: kept.r, k: kept.k });
  const calls: Api = api(connection, () => kept.token, revoked);
  store.set({ name: kept.name, status: connection.status, pair: kept.confirmed ? { kind: "paired" } : { kind: "connecting" } });

  function end(pair: Pair) {
    over = true;
    // Only a pairing that was kept is forgotten: a link that never redeemed kept nothing, and
    // must not cost the phone the pairing it already had.
    if (kept.token) keep(undefined);
    leave();
    connection.close();
    store.set({ pair, projects: undefined });
  }

  /** A token the computer will not take, after it once did: the phone was removed there. */
  function revoked() {
    if (kept.confirmed && !over) end({ kind: "revoked" });
  }

  async function began(session: Begun) {
    if (kept.confirmed) return void refresh();
    if (!kept.token) await redeem(session);
    if (kept.token && !confirming) void confirm();
  }

  async function redeem(session: Begun) {
    try {
      const made = await calls.post<{ token: string }>("/api/pair/complete", { code: kept.secret, device_name: seams.deviceName });
      // Kept before anything else: a reload must show this same code, not a new session's.
      keep({ ...kept, secret: undefined, token: made.token, code: session.confirm, since: now() });
    } catch (why) {
      // Shown even now: a link someone else redeemed first is told apart by this code.
      // Any refusal ends it: a cut connection is retried by the next session, a "no" is not.
      if (why instanceof Refused) end(kept.direct ? { kind: "expired" } : { kind: "used", code: session.confirm });
    }
  }

  async function confirm() {
    confirming = true;
    // On the computer's own network there is nothing to confirm: the first answer lets it in.
    if (!kept.direct) store.set({ pair: { kind: "waiting", code: kept.code ?? "" } });
    while (!over && !kept.confirmed) {
      if (now() - (kept.since ?? 0) > CONFIRM_WITHIN_MS) return end({ kind: "timeout" });
      try {
        await calls.get("/api/projects");
        keep({ ...kept, confirmed: true, code: undefined });
        store.set({ pair: { kind: "paired" } });
        void refresh();
      } catch {
        await pause(CONFIRM_POLL_MS);
      }
    }
    confirming = false;
  }

  /** One project's lanes and who needs the person. A read that failed keeps what was known:
   *  "no lanes" must mean the computer said so, never that a request was cut. */
  async function project(listed: { id: string; name: string }): Promise<Project> {
    const before = store.get().projects?.find((p) => p.id === listed.id);
    const [lanes, cards] = await Promise.all([
      calls.get<LaneInfo[]>(`/p/${listed.id}/api/lanes`).catch(() => undefined),
      calls.get<Pending[]>(`/p/${listed.id}/api/approve/open`).catch(() => undefined),
    ]);
    const needs = cards ? [...new Set(cards.map((card) => card.lane))] : (before?.needs ?? []);
    return { ...listed, lanes: lanes ?? before?.lanes ?? [], needs };
  }

  let refreshing: Promise<void> | undefined;
  /** Read the projects and lanes again. One at a time: two at once would spend the session's streams. */
  function refresh(): Promise<void> {
    refreshing ??= read().finally(() => (refreshing = undefined));
    return refreshing;
  }

  async function read() {
    if (over || !kept.confirmed) return;
    try {
      const listed = await calls.get<{ id: string; name: string }[]>("/api/projects");
      // One project after another, so a computer with many open stays under the stream limit.
      const projects: Project[] = [];
      for (const each of listed) projects.push(await project(each));
      if (!over) store.set({ projects });
    } catch {
      // The status line already says why; the list stays as it was.
    }
  }

  const lane = (patch: Partial<Open> | ((open: Open) => Partial<Open>)) =>
    store.set((state) => (state.open ? { open: { ...state.open, ...(typeof patch === "function" ? patch(state.open) : patch) } } : {}));
  const info = () => {
    const open = store.get().open;
    return open && store.get().projects?.find((p) => p.id === open.project)?.lanes.find((l) => l.id === open.lane);
  };

  /** Keep `path` open for as long as lane `id` is on screen, resuming whenever it is cut. */
  async function follow(id: number, path: () => string, each: (event: { event: string; data: string }) => void) {
    while (id === watching && !over) {
      const stream = calls.stream(path());
      stops.push(stream.stop);
      try {
        for await (const event of stream.events) if (id === watching) each(event);
      } catch (why) {
        // A lane this computer no longer has: nothing to follow.
        if (why instanceof Refused && why.status === NOT_FOUND) return;
      } finally {
        stops = stops.filter((stop) => stop !== stream.stop);
      }
      await pause(STREAM_RETRY_MS);
    }
  }

  async function cards(id: number, project: string, laneId: string) {
    const read = await calls.get<Pending[]>(`/p/${project}/api/approve/open?lane=${encodeURIComponent(laneId)}`).catch(() => undefined);
    if (read && id === watching) lane({ cards: read });
  }

  function open(project: string, laneId: string) {
    leave();
    // Only a project the computer listed: the id goes into a path, and the address bar is not
    // somewhere to take one from.
    const listed = store.get().projects;
    if (listed && !listed.some((p) => p.id === project)) return;
    const id = ++watching;
    store.set({ open: { project, lane: laneId, view: EMPTY, cards: [], sending: false } });
    const journal = () => {
      const view = store.get().open?.view ?? EMPTY;
      const l = info();
      const query = new URLSearchParams({ lane: laneId, after: String(view.cursor) });
      if (l?.agent) query.set("provider", l.agent);
      if (l?.wt) query.set("wt", l.wt);
      const session = view.session ?? (l?.known ? l.session : undefined);
      if (session) query.set("session", session);
      return `/p/${project}/api/chat/events?${query}`;
    };
    // A terminal lane's turns are its transcript, read from the start on every connect (an offset
    // with a fresh decoder would split the turn in flight); the first turn of a stream replaces
    // what was drawn. `reader=1`: the window that has the lane runs its lifecycle, not this.
    let fresh = false;
    const tail = () => {
      fresh = true;
      const l = info();
      const query = new URLSearchParams({ id: l?.session ?? "", agent: l?.agent ?? "", ops: "1", from: "0", reader: "1" });
      if (l?.wt) query.set("wt", l.wt);
      return `/p/${project}/api/session/tail?${query}`;
    };
    const tailed = (event: { event: string; data: string }) =>
      lane((o) => {
        const clean = fresh && event.event === "turn";
        if (clean) fresh = false;
        return { view: followed(clean ? { ...o.view, conv: EMPTY.conv } : o.view, event) };
      });
    void (store.get().projects ? Promise.resolve() : refresh()).then(() => {
      const l = info();
      if (l && readOnly(l)) void follow(id, tail, tailed);
      else void follow(id, journal, (event) => lane((o) => ({ view: fold(o.view, event) })));
      // The project's own events say when a card was asked, answered or withdrawn.
      void follow(id, () => `/p/${project}/api/events`, (event) => {
        if (event.event === "pending" || event.event === "connected") void cards(id, project, laneId);
        else if (event.event === "terminal.attention" || event.event === "terminal.attention.snapshot") {
          const now = asking(event, laneId);
          if (now !== undefined) lane({ asking: now });
        }
      });
    });
  }

  function leave() {
    watching++;
    stops.splice(0).forEach((stop) => stop());
    store.set({ open: undefined });
  }

  async function send(text: string): Promise<boolean> {
    const open = store.get().open;
    if (!open || !text.trim() || open.sending) return false;
    // Whatever comes back belongs to the lane it was sent from, which may no longer be on screen.
    const from = watching;
    const here = (patch: Partial<Open>) => void (from === watching && lane(patch));
    const l = info();
    if (!l) {
      here({ failed: "Not sent. This lane isn’t open on the computer right now." });
      return false;
    }
    if (readOnly(l) && !typed(l)) return false;
    here({ sending: true, failed: undefined });
    const base = `/p/${open.project}/api/chat`;
    try {
      if (typed(l)) await calls.post(`/p/${open.project}/api/term/send`, { lane: open.lane, text });
      else if (open.view.running) await steer(`${base}/control`, open.lane, text);
      else {
        const session = open.view.session ?? (l.known ? l.session : undefined);
        const body = { id: (seams.uuid ?? uuid)(), lane: open.lane, prompt: text, mode: "acceptEdits", provider: l.agent, session, wt: l.wt, model: l.model, effort: l.effort, auto_commit: true };
        await sent(`${base}/send`, body);
      }
      here({ sending: false });
      return from === watching;
    } catch (why) {
      here({ sending: false, failed: `Not sent. ${said(why, "The connection dropped.")}` });
      return false;
    }
  }

  /** Words join a running turn where the agent can take them; nothing is queued on a phone. */
  async function steer(path: string, laneId: string, prompt: string) {
    const joined = await calls.post<{ ok?: boolean }>(path, { lane: laneId, method: "steer", prompt }).catch((why) => {
      // A dropped connection is its own reason; only the computer's "no" means the turn cannot take words.
      if (why instanceof Cut) throw why;
      return undefined;
    });
    if (!joined?.ok) throw new Refused(CONFLICT, "Wait for this turn, or stop it.");
  }

  /** Post once, and once more with the same id if the connection was cut: the id makes it one turn. */
  async function sent(path: string, body: unknown) {
    try {
      return await calls.post(path, body);
    } catch (why) {
      if (!(why instanceof Cut)) throw why;
      return calls.post(path, body);
    }
  }

  async function stop() {
    const open = store.get().open;
    const l = info();
    if (!open || (l && readOnly(l))) return;
    await calls.post(`/p/${open.project}/api/chat/stop?lane=${encodeURIComponent(open.lane)}`).catch((why) => lane({ failed: said(why, "Couldn’t reach the computer to stop it.") }));
  }

  /** The request that answers `card` with `choice`, as the window would make it. */
  function answering(open: Open, card: Pending, choice: unknown): [string, unknown] {
    const base = `/p/${open.project}/api`;
    const question = typeof choice === "object" && choice !== null && "answers" in choice;
    if (card.provider) {
      const body = question ? choice : { decision: choice, content: null };
      return [`${base}/chat/control`, { lane: open.lane, method: "answer", id: card.id, answer: body }];
    }
    if (question) {
      const text = Object.entries((choice as { answers: Record<string, string> }).answers).map(([q, a]) => `${q}: ${a}`).join("\n");
      return [`${base}/approve/answer`, { id: card.id, decision: "deny", session: card.session_id, rules: [], scope: "session", answer: text }];
    }
    return [`${base}/approve/answer`, { id: card.id, decision: choice === "deny" ? "deny" : "allow", session: card.session_id, rules: [], scope: "once", answer: "" }];
  }

  async function answer(card: Pending, choice: unknown) {
    const open = store.get().open;
    if (!open) return;
    const from = watching;
    try {
      const receipt = await calls.post<{ ok?: boolean } | undefined>(...answering(open, card, choice));
      if (from !== watching) return;
      // Not waiting any more: answered on the computer, or the turn moved on without it.
      const late = receipt?.ok === false ? "That was already answered, or the turn moved on." : undefined;
      lane((o) => ({ failed: late, cards: o.cards.filter((c) => c.id !== card.id), view: { ...o.view, asked: o.view.asked.filter((c) => c.id !== card.id) } }));
    } catch (why) {
      if (from === watching) lane({ failed: said(why, "Couldn’t deliver your answer. Try again.") });
    }
  }

  connection.retry();
  return {
    store,
    retry: () => connection.retry(),
    forget: () => end({ kind: "none" }),
    async notifyAt(push) {
      if (!kept.confirmed) return false;
      try {
        if (!push) return false;
        await calls.post("/api/push", push);
        return true;
      } catch {
        return false;
      }
    },
    refresh,
    open,
    leave,
    send,
    stop,
    answer,
    close() {
      over = true;
      leave();
      connection.close();
    },
  };
}
