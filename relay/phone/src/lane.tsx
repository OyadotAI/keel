// The third screen: one lane's turns, the cards holding it, and the composer: a terminal lane's
// types into the computer's terminal; a lane running outside Oya Factory says to type there.
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { Card } from "./cards";
import { laneState, readOnly, typed, waiting, type Controller, type LaneInfo, type Open, type State } from "./controller";
import { STATE_WORD } from "./home";
import { Icon, Spinner } from "./icons";
import { TurnView } from "./turn";

/** Turns drawn at first; the rest are behind "Show earlier". */
const RECENT_TURNS = 30;
/** How close to the bottom still counts as being at the bottom, in pixels. */
const NEAR_BOTTOM = 80;
const DRAFT = "oya-factory.draft.";

const readDraft = (lane: string) => {
  try {
    return localStorage.getItem(DRAFT + lane) ?? "";
  } catch {
    return "";
  }
};
const writeDraft = (lane: string, text: string) => {
  try {
    if (text) localStorage.setItem(DRAFT + lane, text);
    else localStorage.removeItem(DRAFT + lane);
  } catch {
    // Storage is off; the draft lasts as long as the page.
  }
};

/** What the empty field says, by the lane's state and the connection's. It names no agent:
 *  whether words can join a running turn is the computer's to say, and it says so if not. */
function placeholder(state: ReturnType<typeof laneState>, online: boolean): string {
  if (!online) return "Reconnecting…";
  return state === "needs" ? "Answer the card above" : "Message";
}

/** The round button: Send when there are words, Stop when a turn runs and there are none. */
function Go({ text, running, open, online, send, stop }: { text: string; running: boolean; open: Open; online: boolean; send(): void; stop?(): void }) {
  if (open.sending) return <button class="go send" disabled aria-label="Sending"><Spinner size={18} /></button>;
  if (running && !text.trim() && stop) return <button class="go stop" aria-label="Stop" disabled={!online} onClick={stop}><Icon name="stop" size={18} /></button>;
  return <button class="go send" aria-label="Send" disabled={!online || !text.trim()} onClick={send}><Icon name="up" size={18} /></button>;
}

/** The field and its button. In a terminal lane the words are typed into the computer's
 *  terminal, and there is no Stop: interrupting a terminal agent is done at the terminal. */
function Composer({ open, app, online, terminal }: { open: Open; app: Controller; online: boolean; terminal: boolean }) {
  const [text, setText] = useState(() => readDraft(open.lane));
  const box = useRef<HTMLTextAreaElement>(null);
  const write = (next: string) => {
    setText(next);
    writeDraft(open.lane, next);
  };
  const send = async () => {
    // Kept until the computer has it: a failed send leaves the words where they were.
    if (await app.send(text)) write("");
    box.current?.focus();
  };
  return (
    <footer class="composer">
      {open.failed && <p class="failure" role="alert">{open.failed}</p>}
      {open.view.error && !open.view.running && <p class="failure" role="alert">{open.view.error}</p>}
      <p class="sr" role="status">{open.sending ? "Sending…" : ""}</p>
      <div class="compose">
        <textarea
          ref={box}
          aria-label="Message"
          placeholder={placeholder(laneState(undefined, undefined, open), online)}
          rows={1}
          value={text}
          disabled={!online || open.sending}
          onInput={(e) => write((e.target as HTMLTextAreaElement).value)}
        />
        <Go text={text} running={open.view.running} open={open} online={online} send={() => void send()} stop={terminal ? undefined : () => void app.stop()} />
      </div>
    </footer>
  );
}

/** In place of the composer on a lane running outside Oya Factory: only the computer types. */
function Watching({ open, lane }: { open: Open; lane: LaneInfo }) {
  const where = lane.interface === "terminal" ? "Terminal lane" : "Outside Oya Factory";
  return (
    <footer class="composer">
      {open.failed && <p class="failure" role="alert">{open.failed}</p>}
      <p class="watching"><Icon name={lane.interface === "terminal" ? "terminal" : "laptop"} size={16} />{open.asking ? "Waiting for your answer on the computer" : `${where} · type on the computer`}</p>
    </footer>
  );
}

/** The first card waiting, docked above the composer so its buttons are never under it. */
function Dock({ open, app }: { open: Open; app: Controller }) {
  const cards = waiting(open);
  const first = cards[0];
  useEffect(() => {
    // A new card says so to a screen reader, but never takes the keyboard from someone typing.
    if (!first || document.activeElement instanceof HTMLTextAreaElement) return;
    document.getElementById(`card-${first.id}`)?.focus({ preventScroll: true });
  }, [first?.id]);
  if (!first) return null;
  return (
    <div class="dock">
      <Card key={first.id} card={first} answer={app.answer} />
      {cards.length > 1 && <p class="more">{cards.length - 1} more waiting</p>}
    </div>
  );
}

/** Follows the bottom only while the person is at the bottom, including when the dock, a
 *  "Show all" or the growing field makes the turns shorter without a scroll. */
function useFollow(deps: unknown[]) {
  const scroller = useRef<HTMLDivElement>(null);
  const atBottom = useRef(true);
  const [behind, setBehind] = useState(false);
  const pin = () => scroller.current && (scroller.current.scrollTop = scroller.current.scrollHeight);
  // Before paint, so a lane opens at its end rather than being seen scrolling there.
  useLayoutEffect(() => {
    if (atBottom.current) pin();
    else setBehind(true);
  }, deps);
  useEffect(() => {
    const el = scroller.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const sized = new ResizeObserver(() => atBottom.current && pin());
    sized.observe(el);
    return () => sized.disconnect();
  }, []);
  const scrolled = () => {
    const el = scroller.current!;
    atBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < NEAR_BOTTOM;
    if (atBottom.current) setBehind(false);
  };
  const toBottom = () => {
    atBottom.current = true;
    setBehind(false);
    pin();
  };
  return { scroller, scrolled, behind, toBottom };
}

export function LaneScreen({ state, app }: { state: State; app: Controller }) {
  const open = state.open!;
  const [earlier, setEarlier] = useState(false);
  const info = state.projects?.find((p) => p.id === open.project)?.lanes.find((l) => l.id === open.lane);
  const turns = open.view.conv.turns;
  const shown = earlier ? turns : turns.slice(-RECENT_TURNS);
  const cards = waiting(open);
  const { scroller, scrolled, behind, toBottom } = useFollow([open.view, cards.length]);
  const now = laneState(undefined, undefined, open);
  const terminal = !!info && typed(info);
  const watched = !!info && readOnly(info) && !terminal;
  return (
    <main class="lane">
      <header class="bar">
        <a class="back" href="#home" aria-label="Back to lanes"><Icon name="back" size={24} />Lanes</a>
        <div class="bar-title">
          <h1 tabIndex={-1}>{info?.title || "Lane"}</h1>
          <p class={`status-word ${now}`}>{STATE_WORD[now]}</p>
        </div>
      </header>
      <div class="turns" ref={scroller} onScroll={scrolled}>
        {!open.view.loaded && <p class="connecting pad" role="status"><Spinner />Reading this lane…</p>}
        {open.view.loaded && turns.length === 0 && <p class="dim pad">{watched ? "Nothing here yet. Start it on the computer." : "Nothing here yet. Send a message to start."}</p>}
        {open.view.loaded && !earlier && turns.length > RECENT_TURNS && <button class="link" onClick={() => setEarlier(true)}>Show earlier</button>}
        {/* Drawn once caught up: a replay arrives in batches, and drawing each one is a scroll. */}
        {open.view.loaded && shown.map((turn) => <TurnView key={turn.id} turn={turn} />)}
      </div>
      <div class="lane-foot">
        {behind && <button class="jump" onClick={toBottom}>New activity</button>}
        <Dock open={open} app={app} />
        {watched ? <Watching open={open} lane={info} /> : <Composer key={open.lane} open={open} app={app} online={state.status.kind === "online"} terminal={terminal} />}
      </div>
    </main>
  );
}
