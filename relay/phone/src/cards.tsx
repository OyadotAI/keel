// The cards that hold a turn until the person answers: a permission, a question, or one the
// phone cannot answer and says so.
import type { ComponentChildren } from "preact";
import { useState } from "preact/hooks";
import type { Pending } from "./fold";
import { Icon } from "./icons";
import { Clipped } from "./turn";

/** How many lines of a command are drawn before "Show all". */
const COMMAND_LINES = 6;
const QUESTION = "AskUserQuestion";
/** The choices that say no, drawn red; every other choice allows something, whatever its wording. */
const REFUSALS = new Set(["deny", "decline", "cancel", "abort"]);
/** Cards whose answer needs something only the computer's window draws. */
const COMPUTER_ONLY = new Set(["ExitPlanMode", "BrowserChoice"]);

interface Question {
  id?: string;
  question: string;
  options?: { label: string }[];
  multiSelect?: boolean;
}

const questions = (card: Pending): Question[] => {
  const asked = card.input?.questions;
  return Array.isArray(asked) ? asked.filter((q): q is Question => !!q && typeof q.question === "string") : [];
};

/** Whether this card is one a phone cannot answer: a plan, a browser choice, a form to fill. */
export function computerOnly(card: Pending): boolean {
  const input = card.input ?? {};
  const form = "requestedSchema" in input || typeof input.url === "string";
  const asked = questions(card);
  // A question with nothing to tap (free text, or one this page cannot read) has no answer here.
  const open = asked.some((q) => !q.options?.length) || ((card.tool === QUESTION || card.kind === "question") && !asked.length);
  return COMPUTER_ONLY.has(card.tool) || form || open;
}

type Answer = (card: Pending, choice: unknown) => Promise<void>;

function Questions({ card, answer, head }: { card: Pending; answer: Answer; head: ComponentChildren }) {
  const asked = questions(card);
  const [picked, setPicked] = useState<Record<number, string[]>>({});
  const [busy, setBusy] = useState(false);
  const send = async (picks: Record<number, string[]>) => {
    setBusy(true);
    await answer(card, { answers: Object.fromEntries(asked.map((q, i) => [q.id ?? q.question, (picks[i] ?? []).join(", ")])) });
    setBusy(false);
  };
  const pick = (i: number, label: string) => {
    const q = asked[i];
    const old = picked[i] ?? [];
    const next = { ...picked, [i]: q.multiSelect ? (old.includes(label) ? old.filter((o) => o !== label) : [...old, label]) : [label] };
    setPicked(next);
    // One question with one answer is answered by the tap itself.
    if (asked.length === 1 && !q.multiSelect) void send(next);
  };
  const whole = asked.every((_, i) => picked[i]?.length);
  return (
    <Body
      head={head}
      main={asked.map((q, i) => (
        <fieldset key={i} disabled={busy}>
          <legend>{q.question}</legend>
          {q.options?.map((option) => (
            <button key={option.label} class="wide" aria-pressed={!!picked[i]?.includes(option.label)} onClick={() => pick(i, option.label)}>{option.label}</button>
          ))}
        </fieldset>
      ))}
      actions={(asked.length > 1 || asked[0]?.multiSelect) && [<button key="send" class="wide primary" disabled={!whole || busy} onClick={() => void send(picked)}>Send answer</button>]}
    />
  );
}

function Permission({ card, answer, head }: { card: Pending; answer: Answer; head: ComponentChildren }) {
  const [busy, setBusy] = useState(false);
  const input = card.input ?? {};
  const command = card.command || (typeof input.command === "string" ? input.command : "");
  const choices = card.provider && card.choices?.length ? card.choices : [{ label: "Allow once", value: "allow" }, { label: "Deny", value: "deny" }];
  const choose = async (value: unknown) => {
    setBusy(true);
    await answer(card, value);
    setBusy(false);
  };
  return (
    <Body
      head={head}
      main={<>
        {card.reason && <p class="dim small">{card.reason}</p>}
        {command && <Clipped text={`$ ${command}`} lines={COMMAND_LINES} />}
      </>}
      actions={choices.map((choice, i) => (
        <button key={i} class={`wide${i === 0 ? " primary" : REFUSALS.has(String(choice.value)) ? " danger" : ""}`} disabled={busy} onClick={() => void choose(choice.value)}>{choice.label}</button>
      ))}
    />
  );
}

function title(card: Pending): string {
  if (card.tool === QUESTION || card.kind === "question") return "The agent has a question";
  if (computerOnly(card)) return "The agent is waiting for you";
  return card.tool === "Bash" || card.command ? "The agent wants to run a command" : `The agent wants to use ${card.tool}`;
}

/** A card's words scroll; its buttons stay pinned under them, two side by side, more stacked. */
function Body({ head, main, actions }: { head: ComponentChildren; main: ComponentChildren; actions?: ComponentChildren[] | false }) {
  const count = actions ? actions.length : 0;
  return (
    <>
      <div class="card-body">{head}{main}</div>
      {count > 0 && <div class={`card-actions${count === 2 ? " pair2" : ""}`}>{actions}</div>}
    </>
  );
}

export function Card({ card, answer }: { card: Pending; answer: Answer }) {
  const question = card.tool === QUESTION || card.kind === "question";
  const head = (
    <div class="card-head">
      <span class="tile"><Icon name="alert" size={18} /></span>
      <div>
        <p>Needs you</p>
        <h2 id={`card-${card.id}`} tabIndex={-1}>{title(card)}</h2>
      </div>
    </div>
  );
  return (
    <section class="card" aria-labelledby={`card-${card.id}`}>
      {computerOnly(card) ? (
        <Body head={head} main={<p class="dim">Answer this on the computer.</p>} />
      ) : question ? (
        <Questions card={card} answer={answer} head={head} />
      ) : (
        <Permission card={card} answer={answer} head={head} />
      )}
    </section>
  );
}
