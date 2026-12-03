// One turn, as the phone draws it: what was asked, what the agent said, one row per tool call.
import { useState } from "preact/hooks";
import type { Call, Turn } from "../../../desktop/src/reduce";

/** How many lines of a call's input or output are drawn before "Show all". */
const GLANCE_LINES = 12;
const MS_PER_SECOND = 1000;
const SECONDS_PER_MINUTE = 60;
const FENCE = "```";
const GLYPH: Record<Call["state"], string> = { running: "", ok: "✓", failed: "✕", interrupted: "■" };
const STATE_WORD: Record<Call["state"], string> = { running: "Running", ok: "Done", failed: "Failed", interrupted: "Stopped" };

/** Prose with its fenced code set apart; a code block scrolls sideways and never widens the page. */
export function Prose({ text, cls = "" }: { text: string; cls?: string }) {
  const parts = text.split(FENCE);
  return (
    <div class={`prose ${cls}`}>
      {parts.map((part, i) => (i % 2 ? <pre key={i} class="code">{part.replace(/^[^\n]*\n/, "")}</pre> : part.trim() && <p key={i}>{part.trim()}</p>))}
    </div>
  );
}

/** Long text behind "Show all". */
export function Clipped({ text, lines = GLANCE_LINES }: { text: string; lines?: number }) {
  const [all, setAll] = useState(false);
  const rows = text.split("\n");
  const long = rows.length > lines;
  return (
    <>
      <pre class="code">{all || !long ? text : `${rows.slice(0, lines).join("\n")}\n…`}</pre>
      {long && !all && <button class="link" onClick={() => setAll(true)}>Show all</button>}
    </>
  );
}

function CallRow({ call }: { call: Call }) {
  const [open, setOpen] = useState(false);
  const input = call.input && Object.keys(call.input).length ? JSON.stringify(call.input, null, 2) : "";
  return (
    <div class={`call ${call.state}`}>
      <button class="call-row" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span class={`glyph ${call.state}`} aria-hidden="true">{GLYPH[call.state]}</span>
        <span class="sr">{STATE_WORD[call.state]}: </span>
        <span class="call-tool">{call.tool}</span>
        <span class="call-subject">{call.state === "interrupted" ? "Stopped" : call.subject}</span>
      </button>
      {open && (
        <div class="call-detail">
          {input && <Clipped text={input} />}
          {call.output ? <Clipped text={call.output} /> : <p class="dim small">{call.state === "running" ? "Still running." : "No output."}</p>}
        </div>
      )}
    </div>
  );
}

function took(ms: number): string {
  const seconds = Math.round(ms / MS_PER_SECOND);
  return seconds < SECONDS_PER_MINUTE ? `${seconds}s` : `${Math.floor(seconds / SECONDS_PER_MINUTE)}m ${seconds % SECONDS_PER_MINUTE}s`;
}

export function TurnView({ turn }: { turn: Turn }) {
  const stopped = turn.closed === "interrupted" || turn.closed === "stopped";
  return (
    <article class="turn">
      {turn.prompt && <div class="prompt">{turn.prompt}</div>}
      {turn.steps.map((step) => {
        const id = step.slice(2);
        if (step.startsWith("c:")) return turn.calls[id] && !turn.calls[id].parent ? <CallRow key={step} call={turn.calls[id]} /> : null;
        const block = turn.blocks[id];
        if (!block?.text.trim()) return null;
        if (block.kind === "you") return <div key={step} class="prompt">{block.text}</div>;
        return <Prose key={step} text={block.text} cls={block.kind === "say" ? "" : "dim"} />;
      })}
      {turn.failures.map((failure, i) => <p key={i} class="failure" role="alert">✕ The turn failed. {failure.message}</p>)}
      {turn.closed && <p class="turn-end dim">{stopped ? "Stopped" : "Done"}{turn.ms ? ` · ${took(turn.ms)}` : ""}</p>}
    </article>
  );
}
