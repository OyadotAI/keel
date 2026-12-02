// Lane surfaces preserve running terminals while exposing the selected conversation and evidence.
import { SubagentsPane } from "./SubagentsPane";
import { lazy, Suspense, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Virtuoso } from "react-virtuoso";
import { post } from "../api";
import { useStore } from "../store";
import { QuietLine, stateOf, TurnView } from "./Turn";
import { Git } from "./Git";
import { Review } from "./Review";
import { Jobs } from "./Jobs";
import { Preview } from "./Preview";
import { Browser } from "./Browser";
import { useTab } from "../browser";
import { Readiness } from "./Readiness";
import { Icon } from "./icons";
import { Chat } from "./Chat";
import { Context } from "./Context";
import { label, matches } from "../keys";
import { walkFiles } from "./kit";
import { Tabs } from "./kit";
import { Floating } from "./Menu";

const Terminal = lazy(() => import("./Terminal").then((m) => ({ default: m.Terminal })));

export type Tab = "turns" | "git" | "review" | "jobs" | "preview" | "readiness" | "context" | "browser";
// The Browser tab last: ⌥1–7 are pinned by position, so it takes ⌥8 rather than renumbering them.
export const TABS: Tab[] = ["turns", "git", "review", "jobs", "preview", "readiness", "context", "browser"];

/// Every lane opened this session, its agent running in its own terminal. Only the active one is
/// shown; the rest stay mounted (hidden, not unmounted), because a terminal that closes ends the
/// agent in it and switching lanes must never stop a turn.
export function Agents() {
  const active = useStore((s) => s.active);
  const terminalLanes = useStore((s) => s.opened.filter((id) => s.lanes[id]?.interface === "terminal").join(","));
  const surface = useStore((s) => s.active ? s.lanes[s.active]?.interface : undefined);
  const showing = useStore((s) => !s.settings && !s.creating && !s.extensions);
  return <>
    <Suspense fallback={<div className="terminal-state muted">Loading terminal…</div>}>
      {terminalLanes.split(",").filter(Boolean).map((id) => <Terminal key={id} lane={id} agent hidden={!showing || active !== id} />)}
    </Suspense>
    {active && surface !== "terminal" && <SubagentsPane key={active} lane={active} hidden={!showing} surface="chat"><Chat lane={active} /></SubagentsPane>}
  </>;
}

/// One shell tab: its own PTY, and the name the person gave it, if any.
interface ShellTab { id: number; name?: string }
let nextShell = 1;

/// Tabs of shells, their names, and the right-click menu. Kept out of `Shell` so it stays a layout.
function useShellTabs(close: () => void) {
  const [tabs, setTabs] = useState<ShellTab[]>(() => [{ id: nextShell++ }]);
  const [shown, setShown] = useState(tabs[0].id);
  const [titles, setTitles] = useState<Record<number, string>>({});
  const [renaming, setRenaming] = useState<number | null>(null);
  const [menu, setMenu] = useState<{ id: number; at: DOMRect } | null>(null);
  const add = () => { const id = nextShell++; setTabs((t) => [...t, { id }]); setShown(id); };
  const remove = (id: number) => {
    const rest = tabs.filter((t) => t.id !== id);
    if (!rest.length) return close();
    setTabs(rest);
    if (shown === id) setShown(rest[Math.max(0, tabs.findIndex((t) => t.id === id) - 1)].id);
  };
  const rename = (id: number, name: string) => {
    setTabs((t) => t.map((x) => (x.id === id ? { ...x, name: name.trim() || undefined } : x)));
    setRenaming(null);
  };
  const nameOf = (t: ShellTab, i: number) => t.name ?? titles[t.id] ?? `Terminal ${i + 1}`;
  return { tabs, shown, setShown, setTitles, renaming, setRenaming, menu, setMenu, add, remove, rename, nameOf };
}

/// Shells in the lane's checkout, under the agent: for the commands you want to run yourself.
/// Several at once, as tabs; each tab is its own PTY, kept running while another is shown.
/// ⌘T opens one and ⌘W closes the one shown while focus is in the terminals.
export function Shell({ lane, close, hidden = false, max = false, toggleMax }: { lane: string; close: () => void; hidden?: boolean; max?: boolean; toggleMax?: () => void }) {
  const t = useShellTabs(close);
  // Capture, so the chord is taken before xterm or the window's own ⌘W (close lane) sees it.
  const keys = (e: React.KeyboardEvent) => {
    const chord = matches(e.nativeEvent, { key: "t" }) ? "new" : matches(e.nativeEvent, { key: "w" }) ? "close" : undefined;
    if (!chord) return;
    e.preventDefault();
    e.stopPropagation();
    if (chord === "new") t.add(); else t.remove(t.shown);
  };
  return (
    <div className="shell" style={hidden ? { display: "none" } : undefined} onKeyDownCapture={keys}>
      <div className="shell-bar">
        <Icon name="terminal" size={13} />
        <div className="shell-tabs" role="tablist" aria-label="Terminals">
          {t.tabs.map((tab, i) => <ShellTabView key={tab.id} name={t.nameOf(tab, i)} tab={tab} active={tab.id === t.shown} renaming={t.renaming === tab.id}
            show={() => t.setShown(tab.id)} startRename={() => t.setRenaming(tab.id)} rename={(name) => t.rename(tab.id, name)} cancel={() => t.setRenaming(null)}
            remove={() => t.remove(tab.id)} openMenu={(at) => t.setMenu({ id: tab.id, at })} />)}
        </div>
        <button className="ghost" onClick={t.add} aria-label="New terminal" title={`New terminal (${label({ key: "t" })})`}><Icon name="plus" size={14} /></button>
        <span className="spacer" />
        {toggleMax && <button className="ghost" onClick={toggleMax} aria-label={max ? "Restore the terminal size" : "Maximize the terminal"} title={max ? "Restore" : "Maximize"}><Icon name={max ? "minimize-2" : "maximize"} size={13} /></button>}
        <button className="ghost" onClick={close} aria-label="Hide the terminals" title={`Hide the terminals (${label({ key: "j" })})`}>
          <Icon name="x" size={14} />
        </button>
      </div>
      {t.menu && <Floating anchor={t.menu.at} onClose={() => t.setMenu(null)}>
        <button onClick={() => (t.setRenaming(t.menu!.id), t.setShown(t.menu!.id), t.setMenu(null))}><Icon name="pencil" size={14} /> Rename…</button>
        <button onClick={() => (t.setMenu(null), t.add())}><Icon name="plus" size={14} /> New terminal</button>
        <div className="sep" />
        <button onClick={() => (t.setMenu(null), t.remove(t.menu!.id))}><Icon name="x" size={14} /> Close terminal</button>
      </Floating>}
      <Suspense fallback={null}>
        {t.tabs.map((tab) => <Terminal key={tab.id} lane={lane} hidden={hidden || tab.id !== t.shown} onExit={() => t.remove(tab.id)} onTitle={(title) => t.setTitles((all) => ({ ...all, [tab.id]: title }))} />)}
      </Suspense>
    </div>
  );
}

/// One tab in the strip: its name (double-click or right-click to rename) and its close.
function ShellTabView({ name, tab, active, renaming, show, startRename, rename, cancel, remove, openMenu }: {
  name: string; tab: ShellTab; active: boolean; renaming: boolean; show: () => void; startRename: () => void;
  rename: (name: string) => void; cancel: () => void; remove: () => void; openMenu: (at: DOMRect) => void;
}) {
  const cancelled = useRef(false);
  return <div className={`shell-tab${active ? " active" : ""}`} onContextMenu={(e) => (e.preventDefault(), openMenu(new DOMRect(e.clientX, e.clientY, 0, 0)))}>
    {renaming
      ? <input className="shell-rename" autoFocus defaultValue={tab.name ?? ""} placeholder={name} aria-label="Terminal name"
          onFocus={(e) => e.currentTarget.select()}
          onBlur={(e) => (cancelled.current ? cancel() : rename(e.currentTarget.value), cancelled.current = false)}
          onKeyDown={(e) => { e.stopPropagation(); if (e.key === "Enter") e.currentTarget.blur(); if (e.key === "Escape") { cancelled.current = true; e.currentTarget.blur(); } }} />
      : <button role="tab" aria-selected={active} className="shell-tab-name" onClick={(e) => (e.detail >= 2 ? startRename() : show())} title={`${name} — double-click or right-click to rename`}>{name}</button>}
    <button className="ghost shell-tab-close" onClick={remove} aria-label={`Close ${name}`} title="Close terminal"><Icon name="x" size={12} /></button>
  </div>;
}

/** Hiding the dock or switching layouts/lanes keeps each opened PTY connected. */
export function ShellDock({ lane, open, close, handle }: { lane?: string; open: boolean; close: () => void; handle?: ReactNode }) {
  const [opened, setOpened] = useState<string[]>([]);
  const [max, setMax] = useState(false);
  // xterm measures on the window's resize, which a class change does not send.
  const toggleMax = () => { setMax((m) => !m); requestAnimationFrame(() => window.dispatchEvent(new Event("resize"))); };
  const existing = useStore((s) => Object.keys(s.lanes).sort().join("\n"));
  useEffect(() => {
    setOpened((prev) => {
      const keep = prev.filter((id) => existing.split("\n").includes(id));
      if (open && lane && !keep.includes(lane)) keep.push(lane);
      return keep.length === prev.length && keep.every((id, i) => id === prev[i]) ? prev : keep;
    });
  }, [lane, open, existing]);
  return <div className={`shell-dock${max ? " max" : ""}`} hidden={!open} aria-label="Integrated terminal">
    {handle}
    {opened.map((id) => <Shell key={id} lane={id} hidden={!open || lane !== id} close={close} max={max} toggleMax={toggleMax} />)}
  </div>;
}

/// What Keel shows beside the agent: its turns, read from the transcript, and the machine's side.
export function SidePanel({ lane, tab, setTab, expanded, toggleExpanded, close, ask }: { lane: string; tab: Tab; setTab: (t: Tab) => void; expanded: boolean; toggleExpanded: () => void; close: () => void; ask: (what: "merge" | "discard") => void }) {
  const running = useStore((s) => s.lanes[lane]?.jobs.filter((j) => !j.finished).length ?? 0);
  const changed = useStore((s) => s.lanes[lane]?.git?.changes.length ?? 0);
  const ready = useStore((s) => {
    const p = s.lanes[lane]?.project;
    return p ? s.readiness[p] : undefined;
  });
  const turnRunning = useStore((s) => !!s.lanes[lane]?.running);
  const browsing = !!useTab(lane)?.browsing && turnRunning;
  const names: Record<Tab, string> = { turns: "Turns", git: "Changes", review: "Checks", jobs: "Jobs", preview: "Preview", readiness: "Readiness", context: "Context", browser: "Browser" };
  // Counts as badges, so a tab says there is something there without being opened.
  const badge: Partial<Record<Tab, ReactNode>> = {
    git: changed ? <span className="tab-count">{changed}</span> : null,
    jobs: running ? <span className="tab-badge live">{running}</span> : null,
    readiness: ready?.open ? <span className={`tab-badge${ready.critical ? " critical" : ""}`}>{ready.open}</span> : null,
    // While the agent acts in the page; the tab never comes forward by itself.
    browser: browsing ? <span className="busy-dot tab-dot" role="img" aria-label="Agent is browsing" /> : null,
  };

  return (
    <aside id="workspace-panel" className="side-panel" aria-label="Workspace panel">
      <PanelTabs tab={tab} setTab={setTab} names={names} badge={badge} expand={{ expanded, toggle: toggleExpanded }}>
        <button className="ghost" onClick={close} aria-label="Close workspace panel" title={`Close workspace (${label({ key: "i", alt: true })})`}><Icon name="x" size={14} /></button>
      </PanelTabs>
      <div className="tab-body" data-attention-turns={tab === "turns" ? lane : undefined} tabIndex={tab === "turns" ? -1 : undefined} onKeyDown={walkFiles}>
        {tab === "turns" ? <Turns lane={lane} /> : tab === "git" ? <Git lane={lane} /> : tab === "review" ? <Review lane={lane} ask={ask} /> : tab === "jobs" ? <Jobs lane={lane} /> : tab === "preview" ? <Preview lane={lane} /> : tab === "context" ? <Context key={lane} lane={lane} /> : tab === "browser" ? <Browser lane={lane} /> : <Readiness lane={lane} />}
      </div>
    </aside>
  );
}

/// The four tabs people live in stay in the strip; the rest are one click behind More, and the one
/// chosen from there shows as a fifth tab while it is open. ⌥1–8 still follow `TABS`.
const PRIMARY: Tab[] = ["git", "turns", "review", "browser"];
function PanelTabs({ tab, setTab, names, badge, expand, children }: { tab: Tab; setTab: (t: Tab) => void; names: Record<Tab, string>; badge: Partial<Record<Tab, ReactNode>>; expand: { expanded: boolean; toggle: () => void }; children: ReactNode }) {
  const [more, setMore] = useState<DOMRect | null>(null);
  const shown = PRIMARY.includes(tab) ? PRIMARY : [...PRIMARY, tab];
  const hidden = TABS.filter((t) => !shown.includes(t));
  const hiddenBadge = hidden.map((t) => badge[t]).find(Boolean);
  const item = (id: Tab) => ({ id, label: <>{names[id]} {badge[id]}</>, title: `${names[id]} (${label({ key: String(TABS.indexOf(id) + 1), alt: true })})` });
  return <>
    <Tabs tabs={shown.map(item)} value={tab} onChange={setTab}>
      <button className="ghost panel-more" aria-haspopup="menu" aria-label="More panels" title="More panels" onClick={(e) => setMore(e.currentTarget.getBoundingClientRect())}>{hiddenBadge}<Icon name="chevron-down" size={13} /></button>
      <span className="spacer" />
      {children}
    </Tabs>
    {more && <Floating anchor={more} onClose={() => setMore(null)}>
      {hidden.map((t) => <button key={t} onClick={() => { setMore(null); setTab(t); }}>{names[t]} {badge[t]}<kbd style={{ marginLeft: "auto" }}>{label({ key: String(TABS.indexOf(t) + 1), alt: true })}</kbd></button>)}
      <div className="sep" />
      <button onClick={() => { setMore(null); expand.toggle(); }}><Icon name="maximize" size={13} /> {expand.expanded ? "Put the panel back" : "Expand the panel"}</button>
    </Floating>}
  </>;
}

/// The conversation as turns, newest first — what each one asked, wrote, ran, and how its checks
/// went.
function Turns({ lane }: { lane: string }) {
  const count = useStore((s) => s.lanes[lane]?.conv.turns.length ?? 0);
  const loading = useStore((s) => !!s.lanes[lane]?.known && !s.lanes[lane]?.loaded);
  const rewound = useStore((s) => s.lanes[lane]?.rewound);
  if (count === 0)
    return (
      <div className="panel-empty">
        <h3>{loading ? "Reading the conversation…" : "Nothing has run yet"}</h3>
        {!loading && "Send a message. Each turn shows up here with the files it changed, the commands it ran and the project's checks."}
      </div>
    );
  return <TurnList lane={lane} count={count} rewound={rewound} />;
}

type Item = { kind: "turn"; index: number } | { kind: "quiet"; indices: number[] };

/// Newest first. A run of turns that answered and changed nothing is one quiet group rather than
/// a row each — they are the conversation, which the terminal already shows. Only the newest
/// handful are drawn until asked: a 300-turn session does not build 300 cards to show the last.
function TurnList({ lane, count, rewound }: { lane: string; count: number; rewound?: { number: number; undo: string } }) {
  const [all, setAll] = useState(false);
  // A string, so the selector's answer is equal when nothing that shapes the list changed.
  const shape = useStore((s) => (s.lanes[lane]?.conv.turns ?? []).map((t) => (stateOf(t, false) === "quiet" ? "q" : "t")).join(""));
  const items = useMemo(() => {
    const out: Item[] = [];
    for (let i = shape.length - 1; i >= 0; i--) {
      if (shape[i] === "q") {
        const last = out[out.length - 1];
        if (last?.kind === "quiet") last.indices.push(i);
        else out.push({ kind: "quiet", indices: [i] });
      } else out.push({ kind: "turn", index: i });
    }
    return out;
  }, [shape]);
  const shown = all ? items.length : Math.min(items.length, 6);
  return (
    <div style={{ display: "flex", flexDirection: "column", height: "100%" }}>
      {rewound && <Rewound lane={lane} number={rewound.number} undo={rewound.undo} />}
      <Virtuoso
        className="turns"
        totalCount={shown + (shown < items.length ? 1 : 0)}
        itemContent={(i) =>
          i === shown ? (
            <button className="more-turns" onClick={() => setAll(true)}>
              Show {count - items.slice(0, shown).reduce((n, it) => n + (it.kind === "quiet" ? it.indices.length : 1), 0)} earlier turns
            </button>
          ) : items[i].kind === "turn" ? (
            <TurnView lane={lane} index={(items[i] as { index: number }).index} />
          ) : (
            <QuietGroup lane={lane} indices={(items[i] as { indices: number[] }).indices} />
          )
        }
        computeItemKey={(i) => (i === shown ? "earlier" : items[i].kind === "turn" ? `t${(items[i] as { index: number }).index}` : `q${(items[i] as { indices: number[] }).indices.at(-1)}`)}
      />
    </div>
  );
}

function QuietGroup({ lane, indices }: { lane: string; indices: number[] }) {
  const [open, setOpen] = useState(false);
  if (indices.length === 1)
    return (
      <div className="quiet-group">
        <QuietLine lane={lane} index={indices[0]} />
      </div>
    );
  return (
    <div className="quiet-group">
      <button className="quiet-head" aria-expanded={open} onClick={() => setOpen(!open)}>
        <Icon name={open ? "chevron-down" : "chevron-right"} size={12} />
        {indices.length} replies — no changes
      </button>
      {open && indices.map((i) => <QuietLine key={i} lane={lane} index={i} />)}
    </div>
  );
}

function Rewound({ lane, number, undo }: { lane: string; number: number; undo: string }) {
  const dismiss = () => useStore.setState((s) => ({ lanes: { ...s.lanes, [lane]: { ...s.lanes[lane], rewound: undefined } } }));
  async function undoIt() {
    const l = useStore.getState().lanes[lane];
    const ep = l && useStore.getState().projects[l.project]?.endpoint;
    if (!ep) return;
    try {
      await post(ep, "/api/git/restore", { tree: undo }, { wt: l.wt });
      dismiss();
    } catch (e) {
      // Kept: this bar is the only place the undo is held.
      useStore.setState((s) => ({ lanes: { ...s.lanes, [lane]: { ...s.lanes[lane], error: `Could not undo the rewind: ${e instanceof Error ? e.message : e}. Try again when nothing is writing the tree.` } } }));
    }
  }
  return (
    <div className="panel-note small" style={{ background: "color-mix(in srgb, var(--accent) 8%, transparent)", display: "flex", gap: 8, alignItems: "center" }}>
      <span style={{ flex: 1 }}>Files were rewound to before turn {number}.</span>
      <button className="link small" onClick={undoIt}>
        Undo
      </button>
      <button className="ghost" onClick={dismiss} aria-label="Dismiss">
        <Icon name="x" size={12} />
      </button>
    </div>
  );
}
