// Lane naming and actions share the store's durable session-name flow.
import { SESSION_NAME_LIMIT } from "../lane-names";
import { UpdateButton } from "./UpdateButton";
import { useEffect, useRef, useState } from "react";
import { AGENT_NAME, useStore } from "../store";
import { Floating } from "./Menu";
import { Icon } from "./icons";
import { openSettings } from "./settings/open";
import "./settings/Devices.css";
import { AgentMark } from "./AgentMark";
import { Dialog, restoreFocus } from "./kit";
import { label } from "../keys";
import { LaneViewSwitch } from "./LaneViewSwitch";
import { usePlain } from "../plain";

export type Asking = "merge" | "discard" | "close" | null;

/// The lane's head: its name, where it runs, and its actions behind ⋯ — three bordered buttons on
/// every lane were the loudest thing on screen and the least used.
/// The one place a lane is renamed — the header is on screen whether the sidebar is hidden or the
/// project collapsed, so F2, a double-click and ⌘K all land here. Enter or leaving keeps the name,
/// Esc keeps the old one, and focus goes back to wherever the rename was asked for.
function Rename({ lane, title }: { lane: string; title: string }) {
  // Read before the input mounts and takes focus.
  const [back] = useState(() => document.activeElement);
  const done = useRef(false);
  const field = useRef<HTMLInputElement>(null);
  // A lane switch unmounts the field without a blur; keep what was typed rather than leave the
  // editor armed to reopen on the next visit.
  useEffect(() => () => finish(field.current?.value ?? null), []); // eslint-disable-line react-hooks/exhaustive-deps
  const finish = (name: string | null) => {
    if (done.current) return;
    done.current = true;
    const t = name?.trim();
    useStore.setState({ renaming: null });
    if (t) void useStore.getState().renameLane(lane, t);
    requestAnimationFrame(() => restoreFocus(back));
  };
  return (
    <input
      ref={field}
      autoFocus
      defaultValue={title}
      className="field lane-rename"
      aria-label="Lane name"
      title="Also renames this session in History."
      maxLength={SESSION_NAME_LIMIT}
      onFocus={(e) => e.currentTarget.select()}
      onBlur={(e) => finish(e.target.value)}
      onKeyDown={(e) => (e.key === "Enter" ? finish(e.currentTarget.value) : e.key === "Escape" && (e.stopPropagation(), finish(null)))}
    />
  );
}

export function LaneHeader({ lane, toggleShell, shell }: { lane: string; toggleShell: () => void; shell: boolean }) {
  const title = useStore((s) => s.lanes[lane]?.title);
  const nameSaving = useStore((s) => s.lanes[lane]?.nameSaving);
  const isolated = useStore((s) => s.lanes[lane]?.isolated);
  const wt = useStore((s) => s.lanes[lane]?.wt);
  const agent = useStore((s) => s.lanes[lane]?.agent);
  const [menu, setMenu] = useState<DOMRect | null>(null);
  const [asking, setAsking] = useState<Asking>(null);
  const plain = usePlain(lane);
  const renaming = useStore((s) => s.renaming === lane);
  const setRenaming = (on: boolean) => useStore.setState({ renaming: on ? lane : null });
  return (
    <header className="lane-header">
      <div className="lane-heading">
        {nameSaving && <span className="sr-only" role="status">Saving session name…</span>}
        {renaming ? (
          <Rename lane={lane} title={title ?? ""} />
        ) : (
          <button className="lane-name" onClick={() => setRenaming(true)} title="Rename (F2 in the sidebar)">
            <span>{title}</span>
            <Icon name="pencil" size={12} />
          </button>
        )}
        {/* A chat lane names its agent and nothing about branches: a person from Lovable has none to think about. */}
        <span className="lane-context">{!plain && <><Icon name="branch" size={11} />{isolated ? (wt ? `keel/${wt}` : "Own branch") : "Project workspace"}<span className="lane-context-separator">/</span></>}<AgentMark agent={agent} />{AGENT_NAME[agent ?? "claude"]}</span>
      </div>
      <UpdateButton />
      <LaneViewSwitch lane={lane} />
      {/* Words, not an icon alone: a bare phone glyph in a row of glyphs told nobody what it did. */}
      <button className="pair-phone" title="Use Oya Factory from your phone" onClick={() => openSettings("devices")}>
        <Icon name="phone" size={14} />Pair phone
      </button>
      <button className="ghost shell-toggle" aria-pressed={shell} aria-label={shell ? "Close the terminal" : "Open a terminal"} title={`Terminal (${label({ key: "j" })})`} onClick={toggleShell}>
        <Icon name="terminal" />
      </button>
      <div className="lane-chat-actions">
        <button className="ghost" aria-label="New chat" title="New chat" onClick={() => useStore.getState().newConversationFrom(lane)}><Icon name="plus" /></button>
        <button className="ghost" aria-label="Lane actions" title="Lane actions" onClick={(e) => setMenu(e.currentTarget.getBoundingClientRect())}><Icon name="more" /></button>
        <button className="ghost" aria-label="Close lane" title={`Close lane (${label({ key: "w" })})`} onClick={() => setAsking("close")}><Icon name="x" /></button>
      </div>
      {menu && (
        <Floating anchor={menu} onClose={() => setMenu(null)}>
          <LaneViewSwitch lane={lane} menu onSwitch={() => setMenu(null)} />
          <button onClick={() => (setMenu(null), toggleShell())}>{shell ? "Close the shell" : "Open a shell"}</button>
          <button onClick={() => (setMenu(null), setRenaming(true))}>Rename lane…</button>
          <button onClick={() => { setMenu(null); useStore.setState({ panelTab: "context" }); requestAnimationFrame(() => document.querySelector<HTMLElement>(".task-handoff summary")?.focus()); }}>Continue with…</button>
          <div className="sep" />
          {isolated && wt && (
            <>
              <button onClick={() => (setMenu(null), setAsking("merge"))}>{plain ? "Add these changes to your project…" : "Merge lane…"} <kbd>{label({ key: "m", shift: true })}</kbd></button>
              <button onClick={() => (setMenu(null), setAsking("discard"))}>{plain ? "Throw away this chat's changes…" : "Discard lane…"} <kbd>{label({ key: "Backspace", shift: true })}</kbd></button>
            </>
          )}
          <button onClick={() => (setMenu(null), setAsking("close"))}>Close lane <kbd>{label({ key: "w" })}</kbd></button>
        </Floating>
      )}
      {asking && <Confirm lane={lane} what={asking} done={() => setAsking(null)} />}
    </header>
  );
}

/// Merge, discard and close each say what they will do before they do it — in the middle of
/// the window, because each is a decision about the whole lane.
export function Confirm({ lane, what, done }: { lane: string; what: Asking; done: () => void }) {
  const wt = useStore((s) => s.lanes[lane]?.wt);
  const title = useStore((s) => s.lanes[lane]?.title);
  const busy = useStore((s) => !!s.lanes[lane]?.running);
  const loss = useStore((s) => s.lanes[lane]?.confirmDiscard);
  const plain = usePlain(lane);
  const { merge, discard, closeLane } = useStore.getState();
  if (what === "merge")
    return (
      <Dialog title={plain ? "Add these changes to your project?" : `Merge keel/${wt}?`} onClose={done}>
        <p>
          {plain
            ? "Everything this chat changed goes into your project, and the chat closes."
            : <>Into the branch it was cut from, with <code>--no-ff</code> so the lane stays one reviewable merge. The lane closes and its branch is deleted.</>}
          {busy && (plain ? " Wait for it to finish first." : " The agent is mid-turn — merge when it is idle.")}
        </p>
        <div className="actions">
          <button className="primary" disabled={busy} onClick={() => (done(), void merge(lane))}>
            {plain ? "Add to project" : "Merge"}
          </button>
          <button onClick={done}>Cancel</button>
        </div>
      </Dialog>
    );
  if (what === "discard")
    return (
      <Dialog title={plain ? "Throw away this chat's changes?" : `Discard keel/${wt}?`} onClose={done} tone="danger">
        <p>{loss ?? (plain ? "This can't be undone." : "Its branch and its checkout under .keel/worktrees are deleted. This cannot be undone.")}</p>
        <div className="actions">
          <button
            className="danger"
            disabled={busy}
            onClick={async () => {
              // Asked once without force: the daemon either discards, or says what it would lose
              // — shown here, with the forced button.
              await discard(lane, !!loss);
              if (!useStore.getState().lanes[lane]?.confirmDiscard || loss) done();
            }}
          >
            {loss ? (plain ? "Throw away anyway" : "Discard anyway") : plain ? "Throw away" : "Discard"}
          </button>
          <button onClick={done}>Keep it</button>
        </div>
      </Dialog>
    );
  return (
    <Dialog title={`Close “${title ?? "this lane"}”?`} onClose={done}>
      <p>
        {busy ? "The agent is mid-turn in this lane, and closing stops it. " : "Closing ends the agent in this lane. "}
        {plain ? "Its changes stay. Reopen it from the project menu." : wt ? `The branch keel/${wt} and its checkout stay — reopen it from the project's menu.` : "The conversation stays in History, so you can resume it."}
      </p>
      <div className="actions">
        <button className="primary" onClick={() => (done(), closeLane(lane))}>
          Close lane
        </button>
        <button onClick={done}>Keep it open</button>
      </div>
    </Dialog>
  );
}
