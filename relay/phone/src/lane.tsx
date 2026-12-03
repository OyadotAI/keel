// The third screen: one lane's turns, the cards holding it, and the composer.
import { useEffect, useRef, useState } from "preact/hooks";
import { Card } from "./cards";
import type { Controller, Open, State } from "./controller";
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

function Composer({ open, app, online }: { open: Open; app: Controller; online: boolean }) {
  const [text, setText] = useState(() => readDraft(open.lane));
  const box = useRef<HTMLTextAreaElement>(null);
  const waiting = open.cards.length + open.view.asked.length > 0;
  const write = (next: string) => {
    setText(next);
    writeDraft(open.lane, next);
  };
  const send = async () => {
    // Kept until the computer has it: a failed send leaves the words where they were.
    if (await app.send(text)) write("");
    box.current?.focus();
  };
  const status = open.sending ? "Sending…" : waiting ? "Waiting for your response" : open.view.running ? "Working…" : "";
  return (
    <footer class="composer">
      <p class="status dim" role="status">{status}</p>
      {open.failed && <p class="failure" role="alert">{open.failed}</p>}
      {open.view.error && !open.view.running && <p class="failure" role="alert">{open.view.error}</p>}
      <div class="compose-row">
        <textarea ref={box} aria-label="Message" placeholder="Message" rows={1} value={text} disabled={!online || open.sending} onInput={(e) => write((e.target as HTMLTextAreaElement).value)} />
        {open.view.running && <button onClick={() => void app.stop()} disabled={!online}>Stop</button>}
        <button class={waiting ? "" : "primary"} disabled={!online || open.sending || !text.trim()} onClick={() => void send()}>Send</button>
      </div>
    </footer>
  );
}

export function LaneScreen({ state, app }: { state: State; app: Controller }) {
  const open = state.open!;
  const [earlier, setEarlier] = useState(false);
  const [behind, setBehind] = useState(false);
  const scroller = useRef<HTMLDivElement>(null);
  const atBottom = useRef(true);
  const info = state.projects?.find((p) => p.id === open.project)?.lanes.find((l) => l.id === open.lane);
  const turns = open.view.conv.turns;
  const shown = earlier ? turns : turns.slice(-RECENT_TURNS);
  const cards = [...open.cards, ...open.view.asked.filter((asked) => !open.cards.some((c) => c.id === asked.id))];
  // Follows the bottom only while the person is at the bottom.
  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    if (atBottom.current) el.scrollTop = el.scrollHeight;
    else setBehind(true);
  }, [open.view, cards.length]);
  const scrolled = () => {
    const el = scroller.current!;
    atBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < NEAR_BOTTOM;
    if (atBottom.current) setBehind(false);
  };
  const toBottom = () => {
    atBottom.current = true;
    setBehind(false);
    scroller.current!.scrollTop = scroller.current!.scrollHeight;
  };
  return (
    <main class="lane">
      <header class="bar">
        <a class="back" href="#home" aria-label="Back to lanes">‹</a>
        <h1 tabIndex={-1}>{info?.title || "Lane"}</h1>
        <span class={`row-state${open.view.running ? " busy" : ""}`}>{open.view.running ? "Working" : "Idle"}</span>
      </header>
      <div class="turns" ref={scroller} onScroll={scrolled}>
        {!open.view.loaded && <p class="dim pad" role="status">Reading this lane…</p>}
        {open.view.loaded && turns.length === 0 && <p class="dim pad">Nothing here yet. Send a message to start.</p>}
        {!earlier && turns.length > RECENT_TURNS && <button class="link pad" onClick={() => setEarlier(true)}>Show earlier</button>}
        {shown.map((turn) => <TurnView key={turn.id} turn={turn} />)}
        {cards.map((card) => <Card key={card.id} card={card} answer={app.answer} />)}
      </div>
      {behind && <button class="pill" onClick={toBottom}>New activity</button>}
      <Composer key={open.lane} open={open} app={app} online={state.status.kind === "online"} />
    </main>
  );
}
