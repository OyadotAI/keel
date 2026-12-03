// Everything the window shows, in one store. Projects hold lanes; a lane holds its conversation.
//
// Views read with narrow selectors (`useStore(s => s.lanes[id]?.conv.turns[i].blocks[step])`), so a
// streamed token re-renders the one block it landed in. Updates arrive one batch per frame from
// the stream worker, never one per event.

import { readSetup, readSetupRecord, type Readiness, type SetupRecord, type Warning } from "./setup";
import { childScope, disconnectedChildren, type ChildSnapshot } from "./subagents";
import { create } from "zustand";
import { invoke } from "@tauri-apps/api/core";
import { report, track } from "./telemetry";
import { type Endpoint, get, post, url, isRejected, HttpError } from "./api";
import { decline, declined, momentary, rekey, rekeyDrafts, structural, type Moved, type MovePlan, type Moving, type Refusal } from "./relocate";
import { useEditorFiles } from "./editor-files";
import { applyFact, applyFrames, interrupt, appendTranscript, restoreTranscript, type Conversation, type Fact, type Frame } from "./reduce";
import { open as openStream, type Stream } from "./streams";
import { signIn } from "./sign-in";
import { endBanner, needsYou, notify } from "./notify";
import type { Observation } from "./session-usage";
import { sessionEnded } from "./activity";
import { createLaneNames, restoredNaming, sessionForLane, type Naming } from "./lane-names";
import { acceptedReceipt, backToComposer, composerAfterSend, submissionBlock, type FileReference } from "./chat-files";
import { requestChatFocus } from "./chat-focus";
import { createReferenceActions } from "./reference-actions";
import { createQuestionActions } from "./question-actions";
import { createLanePublisher } from "./lane-publisher";
import { createTrustController, type TrustRequest } from "./project-trust";
import { acknowledgeQuestion, resolvedQuestion, type QuestionDrafts } from "./question-drafts";

/// Keep reported totals while removing activity that a lost reader or exited process cannot vouch for.
function inactiveObservation(observed: Observation | undefined): Observation | undefined {
  return observed ? { ...observed, running: false, background: {} } : undefined;
}

import { typeInto, interruptTerminal, terminalConnected, exitTerminal } from "./typers";
import { bindReview, refreshReview } from "./prereview";
import { deliveryChanged, refreshDelivery, type Owner } from "./delivery";
import { closeTab, onBrowser, type Op as BrowserOp } from "./browser";
import { inArea, prepare, type DiffResponse, type GitStatus, type Prepared } from "./git";

/// The daemon's answer to a branch asked of a folder with nothing to branch from.
const PRECONDITION_FAILED = 412;

export interface Pending {
  id: string;
  lane: string;
  tool: string;
  command: string;
  rules: string[];
  input: Record<string, unknown>;
  session_id: string;
  /// Why Oya Factory is asking, when it is not the usual reason.
  reason?: string;
  /// Asked by a subagent the lane's turn started; its own steps are not in the turn.
  subagent?: boolean;
  provider?: Agent;
  kind?: "permission" | "question" | "elicitation";
  choices?: { label: string; value: unknown }[];
}

export interface Job {
  id: string;
  lane: string;
  command: string;
  dir: string;
  started: number;
  finished?: number | null;
  exit?: number | null;
  log: string[];
  /// The first page on this machine the job announced, kept apart from the log's last lines.
  url?: string | null;
  reported: boolean;
}

export interface Session {
  id: string;
  provider?: Agent;
  wt?: string | null;
  title_source?: string | null;
  title_revision?: number;
  title?: string | null;
  branch?: string | null;
  last_active?: string | null;
  messages: number;
  live: boolean;
  busy: boolean;
}

export interface Dev {
  running: boolean;
  url?: string | null;
  command?: string | null;
  elsewhere: boolean;
  owner: string;
  detected?: string | null;
  log: string[];
}

/// What a finished background job says when it is handed back to the conversation. The prefix
/// is how the turn is drawn as a report from the machine rather than as something you typed.
export const JOB_PREFIX = "Background job ";

export interface Project {
  path: string;
  name: string;
  /// Absent until the daemon is up. Daemons start when a project is first used, not at launch.
  endpoint?: Endpoint;
  starting?: boolean;
  error?: string;
  lanes: string[];
  collapsed?: boolean;
  /// Claude Code's sessions in this project, for History. Titles and counts, never contents.
  sessions?: Session[];
  history?: boolean;
}

export type ChatInterface = "chat" | "terminal";
/** Effort levels both runtimes take; `max` is Claude's, and Codex runs it as `xhigh`. */
export const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
export type Effort = (typeof EFFORTS)[number];
export type Agent = "claude" | "codex" | "antigravity" | "opencode";
export const AGENT_NAME: Record<Agent, string> = { claude: "Claude", codex: "Codex", antigravity: "Antigravity", opencode: "OpenCode" };
/** Agents whose chat turn is one process per send: words typed mid-turn can only queue, and Oya Factory's Settings has no sign-in for them. */
export const oneShot = (agent?: Agent) => agent === "antigravity" || agent === "opencode";
export const agentName = (agent?: Agent) => AGENT_NAME[agent ?? "claude"];

export interface Attachment { path: string; name: string; mime?: string; preview?: string }
export interface QueuedMessage { id: string; text: string; attachments: Attachment[]; references?: FileReference[]; system?: string; failed?: boolean }

const COMMANDS_KEY = "keel.commands.";
/** The slash commands an agent last reported, so `/` in a lane that has not run a turn yet offers
 *  them — the CLI knows its commands before you type, and the runtime only says at its first turn. */
export function rememberCommands(agent: Agent | undefined, commands?: string[]) {
  if (!commands?.length) return;
  try { localStorage.setItem(COMMANDS_KEY + (agent ?? "claude"), JSON.stringify(commands)); } catch { /* this lane still has them */ }
}
export function rememberedCommands(agent: Agent | undefined): string[] | undefined {
  try { const saved = JSON.parse(localStorage.getItem(COMMANDS_KEY + (agent ?? "claude")) ?? "null"); return Array.isArray(saved) ? saved.filter((c) => typeof c === "string") : undefined; } catch { return undefined; }
}

function makeReceipt(lane: Lane, prompt: string, attachments: Attachment[], wt?: string, system?: string, references?: FileReference[]): NonNullable<Lane["receipt"]> {
  return { id: crypto.randomUUID(), prompt, session: lane.known ? lane.session : undefined, mode: lane.mode ?? "acceptEdits", model: lane.model, effort: lane.effort, wt, system, references, attachments: attachments.map(({ path, name, mime }) => ({ path, name, mime })) };
}

function isComposerSubmission(lane: Lane, prompt: string, attachments: Attachment[], references: FileReference[]): boolean {
  return prompt === lane.draft || (!lane.draft?.trim() && ((attachments.length > 0 && attachments === lane.attachments) || (references.length > 0 && references === lane.references)));
}

export interface Lane {
  /** Authoritative terminal child evidence is scoped to the current parent and checkout. */
  subagents?: import("./subagents").ChildState;
  browserRevision?: number;
  /** Oya Browser being installed for this lane from the browser card: the installer's last line, then how it ended. */
  browserInstall?: { line?: string; done?: boolean; error?: string | null };
  /// Native CLI prompts are answered in its terminal, never through a synthetic approval card.
  attention?: { id: string; kind: "permission" | "question" };
  attentionSeen?: string;
  attentionRevision?: number;
  /// A turn ended while another lane was on screen; cleared when this lane is opened.
  unseen?: boolean;
  /// Invalidate manual verification when this checkout receives a filesystem or git change.
  reviewRevision?: number;
  context?: import("./context").ContextSnapshot;
  id: string;
  project: string;
  interface?: ChatInterface;
  title: string;
  naming?: Naming;
  nameSaving?: boolean;
  nameLocked?: boolean;
  nameError?: string;
  /// The conversation, chosen by Oya Factory when the lane is made so the transcript to follow is known
  /// before anything is typed.
  session?: string;
  /// Which CLI the lane's terminal runs.
  agent: Agent;
  /// The transcript exists: the next launch resumes the conversation instead of starting it.
  known: boolean;
  /// The conversation is running in a `claude` Oya Factory did not start — a terminal, another app. The
  /// lane follows it and starts nothing until the person takes it over: two processes driving one
  /// conversation is two agents writing one transcript.
  elsewhere?: boolean;
  /// On a branch and checkout of its own (`keel/<wt>`), made on the first send.
  isolated: boolean;
  wt?: string;
  git?: GitStatus;
  /// The file whose diff is open, and the diff, prepared once.
  viewing?: string;
  viewingStaged?: boolean;
  diff?: Prepared;
  diffError?: string;
  /// A discard refused because it would lose work, with what it would lose.
  confirmDiscard?: string;
  /// The checkout was rewound to before a turn; `undo` puts it back.
  rewound?: { number: number; undo: string };
  /// Commands the daemon is running for this lane, outliving the turn that started them.
  jobs: Job[];
  dev?: Dev;
  /** The last dev-server check failed: the Preview says so and offers to ask again. */
  devUnknown?: boolean;
  /** The person stopped this lane's app, so it is not started again on its own. */
  devStopped?: boolean;
  /// Prompts waiting for the turn in flight to end — a finished job's report, mainly. Drained by
  /// every way a turn ends, not just the happy one.
  queued: QueuedMessage[];
  attachments?: Attachment[];
  references?: FileReference[];
  referencePending?: number;
  referenceStatus?: string;
  referenceError?: string;
  conv: Conversation;
  /// Display-only current state; does not authorize queued submissions or finish turns.
  observation?: Observation;
  historyTruncated?: boolean;
  running: boolean;
  loaded: boolean;
  error?: string;
  pending: Pending[];
  questionDrafts?: QuestionDrafts;
  /** The share card was closed at this state of the work (`shareKey`); new work brings it back. */
  shipDismissed?: string;
  draft?: string;
  mode?: "plan" | "acceptEdits";
  model?: string;
  /// Reasoning effort for the next message, as `/model` sets it in the CLI; absent is the default.
  effort?: Effort;
  models?: { value?: string; id?: string; displayName?: string; display_name?: string; name?: string }[];
  commands?: string[];
  managed?: boolean;
  /// A terminal turn the follower saw open live and has not seen close. Claude Code's pid file is
  /// the other witness, and it can be wrong: 2.1.306 left a session `idle` through a whole turn
  /// typed after an interruption, and the lane, the status bar and Turns all read idle while the
  /// agent ran commands. Only a live open counts, and the session ending clears it.
  transcriptOpen?: boolean;
  cursor?: number;
  submitting?: boolean;
  disconnected?: boolean;
  /// Another session is writing this lane's files, so its next message waits: `terminal` or `lane`.
  waiting?: string;
  receipt?: { id: string; prompt: string; session?: string; mode: string; model?: string; effort?: Effort; wt?: string; system?: string; attachments?: Attachment[]; references?: FileReference[] };
  /// A receipt the person discarded as unconfirmed. The daemon may still have accepted it, and its
  /// `accepted` record then arrives: the prompt is running, so it must not stay in the composer.
  discarded?: { id: string; prompt: string; paths?: string[] };
}

interface State {
  chatInterface: ChatInterface;
  setChatInterface(value: ChatInterface): void;
  switchInterface(lane: string, value: ChatInterface): Promise<void>;
  order: string[];
  projects: Record<string, Project>;
  lanes: Record<string, Lane>;
  active?: string;
  /// Settings over the lane, for the active lane's project. Not saved: a relaunch opens on work.
  settings: boolean;
  /// The new-project page over the window.
  creating: boolean;
  /** A project just opened with no lanes, waiting for the person to choose its agent and surface. */
  starting?: string;
  /// A confirmation open for the active lane: merge, discard or close.
  asking: "merge" | "discard" | "close" | null;
  /// The lane whose sidebar row is an input right now — set by F2, a double-click, the menu or the palette.
  renaming: string | null;
  shortcuts: boolean;
  /// The extensions page — skills, subagents, MCP servers, plugins — over the window.
  extensions: boolean;
  extensionsSection?: "agents";
  /// Whether each project is trusted, for the marker that says so while it holds.
  trusted: Record<string, boolean>;
  /** An unsaved, project-bound trust decision; never persisted with the workspace. */
  trustRequest: TrustRequest | null;
  /// What is missing from each project's agent setup, for the warning that says so.
  setup: Record<string, Warning[]>;
  /// What the daemon's automatic setup did or is doing per project: the chip's source when trusted.
  setupRun: Record<string, SetupRecord>;
  /// Open readiness findings per project, for the tab's count.
  readiness: Record<string, Readiness>;
  /// Setup warnings "Install all" handed to a lane's agent, per project, so the popover says they
  /// are with the agent rather than missing. Not saved: the next scan is the truth either way.
  handed: Record<string, { lane: string; ids: string[] }>;
  /// A side-panel tab asked for from outside the window's own state (the sidebar's setup list).
  /// The window shows it and clears the request.
  panelTab?: "turns" | "git" | "review" | "jobs" | "preview" | "readiness" | "context" | "browser";
  /// The project's daemon, started if it is not running. For views that talk to it directly.
  ensure(project: string): Promise<Endpoint>;
  /// Open a folder as a project. `offer`: from the folder picker or a drop, so a folder outside
  /// the Oya Factory workspace is offered a move first, once.
  openProject(path: string, offer?: boolean): Promise<void>;
  /// The move dialog, when one is showing.
  moving: Moving | null;
  /// Ask whether to move a project into the workspace (the project menu), or say why not.
  offerMove(path: string): Promise<void>;
  /// The person's answer to the move dialog: move it, or keep it where it is.
  answerMove(move: boolean): Promise<void>;
  /// Close the move dialog once it has said how it went.
  closeMove(): void;
  closeProject(path: string): Promise<void>;
  newLane(project: string, isolated?: boolean, agent?: Agent, surface?: ChatInterface): string;
  adoptContinuation(source: string, continuation: import("./handoffs").Continuation): string;
  adoptTask(project: string, owner: Owner, title: string): string;
  newConversationFrom(lane: string): string | undefined;
  referenceFile(lane: string, reference: FileReference): Promise<boolean>;
  removeReference(lane: string, reference: FileReference): void;
  writeQuestion(lane: string, request: Pending, index: number, custom: string): void;
  pickQuestion(lane: string, request: Pending, index: number, option: string): void;
  answerQuestion(lane: string, request: Pending): Promise<boolean>;
  dismissQuestion(lane: string, request: string): void;
  useQuestionAsMessage(lane: string, request: string): void;
  /// Lanes whose terminal is running this session. Kept mounted when not on screen: closing a
  /// terminal ends the agent in it, and switching lanes must never stop a turn.
  opened: string[];
  /// Make sure a lane's checkout exists before its terminal starts in it.
  prepare(lane: string): Promise<{ ep: Endpoint; wt?: string } | undefined>;
  /// The lane's terminal is connected: type whatever was waiting for it.
  connected(lane: string): void;
  closeLane(lane: string): Promise<void>;
  renameLane(lane: string, name: string): Promise<boolean>;
  refreshGit(lane: string): Promise<void>;
  /** Close the share card at this state of the work; it stays closed until the work changes. */
  dismissShip(lane: string, key: string): void;
  openDiff(lane: string, path?: string, staged?: boolean): Promise<void>;
  merge(lane: string): Promise<void>;
  refreshJobs(lane: string): Promise<void>;
  stopJob(lane: string, id: string): Promise<void>;
  refreshDev(lane: string): Promise<void>;
  dev(lane: string, start: boolean): Promise<void>;
  resume(project: string, session: Session): void;
  discard(lane: string, force: boolean): Promise<void>;
  select(lane: string): void;
  /// Read a lane's conversation back if it has one and it is not on screen yet.
  load(lane: string): void;
  send(lane: string, prompt: string, attachments?: Attachment[], system?: string, references?: FileReference[]): Promise<boolean>;
  stop(lane: string): Promise<void>;
  editQueued(lane: string, id: string): void;
  removeQueued(lane: string, id: string): void;
  /** Give up on a submission the daemon never confirmed; its text goes back into the composer. */
  discardReceipt(lane: string): void;
  draft(lane: string, text: string): void;
  /// `scope`: "once" lets this call through; "session" and "project" also remember `p.rules`.
  answer(lane: string, p: Pending, decision: "allow" | "deny", answer?: string, scope?: "once" | "session" | "project"): Promise<void>;
}

const SAVED = "keel.layout.v1";
const empty: Conversation = { turns: [] };
const watchers = new Map<string, Stream>();

interface Saved {
  order: string[];
  projects: { path: string; lanes: string[]; collapsed?: boolean }[];
  lanes: { id: string; project: string; title: string; naming?: Naming; session?: string; isolated?: boolean; wt?: string; agent?: Agent; known?: boolean; queued?: QueuedMessage[]; attachments?: Attachment[]; references?: FileReference[]; questionDrafts?: QuestionDrafts; shipDismissed?: string; interface?: ChatInterface; draft?: string; model?: string; effort?: Effort; mode?: "plan" | "acceptEdits"; managed?: boolean; receipt?: Lane["receipt"]; discarded?: Lane["discarded"] }[];
  active?: string;
}

function load(): Pick<State, "order" | "projects" | "lanes" | "active"> {
  try {
    const s = JSON.parse(localStorage.getItem(SAVED) ?? "null") as Saved | null;
    if (!s) return { order: [], projects: {}, lanes: {} };
    const projects: Record<string, Project> = {};
    for (const p of s.projects) projects[p.path] = { ...p, name: basename(p.path) };
    const lanes: Record<string, Lane> = {};
    for (const l of s.lanes) {
      // A lane saved before lanes were the CLI has no session of its own yet; it gets one.
      // No plan mode on screen any more, so a lane saved in it builds rather than planning invisibly.
      lanes[l.id] = { ...l, mode: l.mode === "plan" ? undefined : l.mode, naming: restoredNaming(l.title, l.naming), interface: l.interface ?? "terminal", session: l.session ?? crypto.randomUUID(), agent: l.agent ?? "claude", known: !!l.known, isolated: !!l.isolated, jobs: [], queued: l.queued ?? [], questionDrafts: Object.fromEntries(Object.entries(l.questionDrafts ?? {}).map(([id, draft]) => [id, { ...draft, sending: false }])), conv: empty, running: false, loaded: !l.session, pending: [] };
    }
    return { order: s.order.filter((p) => projects[p]), projects, lanes, active: s.active };
  } catch {
    return { order: [], projects: {}, lanes: {} };
  }
}

function save(s: State): boolean {
  const out: Saved = {
    order: s.order,
    projects: s.order.map((p) => ({ path: p, lanes: s.projects[p].lanes, collapsed: s.projects[p].collapsed })),
    lanes: Object.values(s.lanes).map(({ id, project, title, naming, session, isolated, wt, agent, known, interface: surface, attachments, references, questionDrafts, shipDismissed, queued, draft, model, effort, mode, managed, receipt, discarded }) => ({ id, project, title, naming, session, isolated, wt, agent, known, interface: surface, queued: queued.map((q) => ({ ...q, attachments: q.attachments.map(({ path, name, mime }) => ({ path, name, mime })) })), attachments: attachments?.map(({ path, name, mime }) => ({ path, name, mime })), references, questionDrafts, shipDismissed, draft, model, effort, mode, managed, receipt, discarded })),
    active: s.active,
  };
  try {
    localStorage.setItem(SAVED, JSON.stringify(out));
    return true;
  } catch {
    // Most layout writes are best effort; naming must know whether pending intent is durable.
    return false;
  }
}

export function basename(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).pop() ?? path;
}

const id = () => crypto.randomUUID();

export const useStore = create<State>()((set, getState, api) => {
  const lane = (lid: string, patch: Partial<Lane> | ((l: Lane) => Partial<Lane>)) =>
    set((s) => {
      const l = s.lanes[lid];
      if (!l) return s;
      const next = { ...l, ...(typeof patch === "function" ? patch(l) : patch) };
      // Every way a turn ends passes here, so this is the one place "finished while you were away" is noted.
      // `loaded` keeps a replay that is still catching up from reading as a turn that just ended.
      if (l.loaded && l.running && !next.running && lid !== s.active) next.unseen = true;
      return { lanes: { ...s.lanes, [lid]: next } };
    });
  /// Patch a project only while it is still open: a daemon finishing its start after the project
  /// was closed must not bring a half-entry back.
  const project = (path: string, patch: Partial<Project>) =>
    set((s) => (s.projects[path] ? { projects: { ...s.projects, [path]: { ...s.projects[path], ...patch } } } : s));

  const names = createLaneNames({ read: getState, lane, project, endpoint, persist: () => save(getState()), label: agentName });
  const references = createReferenceActions({ read: getState, patch: lane, endpoint, persist: () => save(getState()), subscribe: api.subscribe });
  const questionActions = createQuestionActions({ read: getState, patch: lane, persist: () => save(getState()), draft: (id, text) => getState().draft(id, text) });
  const starting = new Map<string, Promise<Endpoint>>();
  /// A paired phone reads the lanes from the daemon, which knows only what is published here.
  const publishLanes = createLanePublisher({ read: getState, endpoint: (path) => getState().projects[path]?.endpoint, post, subscribe: api.subscribe });

  /// The daemon for a project, started on first use. One start per project at a time: two
  /// callers asking at once — a lane replaying while the project opens — share it.
  function endpoint(path: string): Promise<Endpoint> {
    const p = getState().projects[path];
    if (!p) return Promise.reject(new Error("That project is closed."));
    if (p.endpoint) return Promise.resolve(p.endpoint);
    const inflight = starting.get(path);
    if (inflight) return inflight;
    project(path, { starting: true, error: undefined });
    const start = invoke<Endpoint>("open_project", { path })
      .then((ep) => {
        if (!getState().projects[path]) {
          // Closed while it started: stop the daemon that just came up.
          void invoke("close_project", { path });
          throw new Error("That project is closed.");
        }
        project(path, { endpoint: ep, starting: false });
        track("project_opened");
        watch(path, ep);
        return ep;
      })
      .catch((e) => {
        report(e, { failure: "daemon-start" });
        project(path, { starting: false, error: String(e) });
        throw e instanceof Error ? e : new Error(String(e));
      })
      .finally(() => starting.delete(path));
    starting.set(path, start);
    return start;
  }

  /// The daemon stopped answering. Forget its address, so the next use asks the shell, which
  /// starts it again if it died and hands back the same one if it did not.
  function lost(path: string, ep: Endpoint) {
    const p = getState().projects[path];
    if (p?.endpoint?.port === ep.port) project(path, { endpoint: undefined });
  }

  const trust = (path: string, ep: Endpoint) =>
    void get<{ trusted: boolean }>(ep, "/api/permissions")
      .then((v) => set((s) => ({ trusted: { ...s.trusted, [path]: v.trusted } })))
      .catch(() => undefined);
  const setup = (path: string, ep: Endpoint) =>
    soon(`setup:${path}`, () =>
      // Ask about `claude` only for a project that runs it: a lane with no agent yet starts as Claude.
      readSetup(ep, !lanesOf(path).length || lanesOf(path).some((id) => getState().lanes[id]?.agent === "claude")).then(
        ({ warnings, readiness }) =>
          set((s) => ({ setup: { ...s.setup, [path]: warnings }, readiness: readiness ? { ...s.readiness, [path]: readiness } : s.readiness })),
        () => undefined,
      ),
    );
  const lanesOf = (path: string) => getState().projects[path]?.lanes ?? [];
  /// Select the project's first lane. A project with none asks which agent and surface to start
  /// with (`starting`) rather than assuming Claude: a terminal lane launches its agent on select.
  const openLane = (path: string) => {
    if (!getState().projects[path]) return;
    const lid = getState().projects[path].lanes[0];
    if (!lid) return set({ starting: path });
    getState().select(lid);
    save(getState());
  };
  /// Coarse on purpose: "this checkout changed, read it again". A `tree.changed` names its
  /// checkout — `wt` absent for the project's own tree — and only the lanes on it read.
  const checkoutChanged = (onlyTree: boolean) => (path: string, _ep: Endpoint, data: unknown) => {
    const wt = (data as { wt?: string | null })?.wt ?? undefined;
    for (const lid of lanesOf(path)) {
      const l = getState().lanes[lid];
      if (l && l.wt === wt) lane(lid, { reviewRevision: (l.reviewRevision ?? 0) + 1 });
      if (l && (!onlyTree || l.wt === wt)) gitSoon(lid);
    }
  };
  /// Whether a lane is working is Claude Code's own word for it, from its pid file.
  function sessionsChanged(path: string, list: Session[]) {
    list = names.reconcile(path, list);
    project(path, { sessions: list });
    for (const lid of lanesOf(path)) {
      const l = getState().lanes[lid];
      // Claude's list says nothing about a Codex lane, and read as "not busy" it set a working
      // one idle every few seconds and drained its queue mid-turn. Its transcript says instead.
      if (l && (l.agent ?? "claude") !== "claude") continue;
      const s = l && list.find((x) => (x.provider ?? "claude") === "claude" && x.id === l.session);
      const busy = !!s && s.live && (s.busy || !!l.transcriptOpen);
      // A session that ended took its background agents with it.
      if (l && s && !s.live) forgetEnded(lid, l);
      outsideKeel(lid, l, s);
      if (!l || (l.managed && l.interface !== "terminal") || l.submitting || (l.running === busy && (!s || l.known))) continue;
      // Idle again: whatever it was asking is no longer being waited on — Esc in the terminal,
      // or the hook's own wait ran out — and what was queued goes next.
      lane(lid, { running: busy, known: l.known || !!s, ...(!busy && l.running ? { pending: [] } : {}) });
      save(getState());
      // Followed from the moment it works, not from the moment it is opened: the lane list says
      // what a terminal is doing, and it can only say what the transcript has been read for.
      if (busy) void follow(lid);
      if (!busy && l.running) {
        // No banner here: the turn's own `turn.ended` fact says it, once, with the checks' verdict.
        gitSoon(lid);
        drain(lid);
      }
    }
  }
  /// A chat lane Oya Factory is not driving is following a conversation someone else runs for exactly as
  /// long as that session is live. Only the terminal pane ever cleared this, so a chat lane opened
  /// from History said "stop it there first" and refused every send until a relaunch.
  function outsideKeel(lid: string, l?: Lane, s?: Session) {
    if (!l || !s || l.interface === "terminal") return;
    const outside = s.live && !l.managed;
    if (!!l.elsewhere === outside) return;
    lane(lid, { elsewhere: outside });
    chatSource(lid);
  }
  /// A reconnect restores waiting quietly; only a new live native request asks for attention.
  function nativeAttention(path: string, lid: string, attention: Lane["attention"], revision: number, live: boolean) {
    const l = getState().lanes[lid];
    if (!l || l.project !== path || l.agent !== "codex" || l.interface !== "terminal") return;
    if (live && revision <= (l.attentionRevision ?? -1)) return;
    lane(lid, { attention, attentionRevision: revision, ...(attention ? { attentionSeen: attention.id } : {}) });
    if (live && attention && l.attentionSeen !== attention.id) void needsYou(`${l.title} is waiting for you`, attention.kind === "permission" ? "Codex needs approval in its terminal." : "Codex asked a question in its terminal.");
  }

  /// What each daemon event means here — one entry per event, so adding one is a line.
  const on: Record<string, (path: string, ep: Endpoint, data: unknown) => void> = {
    "terminal.attention": (path, _ep, data) => {
      const d = (data as { data?: { lane: string; attention?: Lane["attention"] | null; revision: number } })?.data;
      if (d) nativeAttention(path, d.lane, d.attention ?? undefined, d.revision, true);
    },
    "terminal.attention.snapshot": (path, _ep, data) => {
      const snapshot = (data as { data?: { revision: number; lanes: Record<string, Lane["attention"]> } })?.data;
      if (snapshot) for (const lid of lanesOf(path)) nativeAttention(path, lid, snapshot.lanes[lid], snapshot.revision, false);
    },
    pending: (path, _ep, data) => {
      const d = (data as { data?: { lane?: string; withdrawn?: string; answered?: string; answer?: string } })?.data;
      if (d?.answered) {
        for (const lid of lanesOf(path)) lane(lid, (l) => ({ questionDrafts: acknowledgeQuestion(l.questionDrafts, d.answered!, d.answer) }));
        save(getState());
        return;
      }
      // The hook that asked is gone — stopped, or timed out — so its card is a question nobody
      // is waiting on any more. The daemon has already dropped it; so does every lane here.
      if (d?.withdrawn) {
        for (const lid of lanesOf(path)) lane(lid, (l) => (l.pending.some((p) => p.id === d.withdrawn) ? { pending: l.pending.filter((p) => p.id !== d.withdrawn) } : {}));
        return;
      }
      void poll(path, d?.lane);
    },
    // A Codex or Antigravity terminal named its conversation: the lane resumes it from now on,
    // and can switch to the chat view. Never a running Claude lane's — Oya Factory chose that id.
    "terminal.session": (path, _ep, data) => {
      const d = (data as { data?: { lane?: string; session?: string } })?.data;
      const l = d?.lane ? getState().lanes[d.lane] : undefined;
      if (!d?.session || !l || l.project !== path || l.agent === "claude" || l.interface !== "terminal" || l.known) return;
      lane(l.id, { session: d.session, known: true });
      void names.register(l.id);
      save(getState());
      // Followed now, whichever lane is on screen: the sidebar says what it is doing.
      void follow(l.id);
    },
    "browser.install": (path, _ep, data) => {
      const d = (data as { data?: { lane?: string; line?: string; done?: boolean; error?: string | null } })?.data;
      if (!d?.lane || getState().lanes[d.lane]?.project !== path) return;
      lane(d.lane, (current) => ({ browserInstall: d.done ? { ...current.browserInstall, done: true, error: d.error } : { line: d.line } }));
    },
    "browser.binding": (path, _ep, data) => {
      const id = (data as { data?: { lane?: string } })?.data?.lane;
      if (id && getState().lanes[id]?.project === path) lane(id, (current) => ({ browserRevision: (current.browserRevision ?? 0) + 1 }));
    },
    "context.changed": (path, _ep, data) => {
      const d = (data as { data?: { lane: string; snapshot: import("./context").ContextSnapshot } })?.data;
      const current = d && getState().lanes[d.lane];
      if (d && current?.project === path && current.agent === d.snapshot.provider && current.known && current.session === d.snapshot.session) lane(d.lane, { context: d.snapshot });
    },
    "review.changed": (path, _ep, data) => {
      const wt = (data as { wt?: string | null })?.wt ?? undefined;
      for (const lid of lanesOf(path)) {
        const current = getState().lanes[lid];
        if (current && current.wt === wt) lane(lid, { reviewRevision: (current.reviewRevision ?? 0) + 1 });
      }
    },
    "permissions.changed": (path, ep) => trust(path, ep),
    "state.changed": (path, ep) => setup(path, ep),
    "setup.changed": (path, _ep, data) => {
      const d = (data as { data?: SetupRecord })?.data;
      if (d) set((s) => ({ setupRun: { ...s.setupRun, [path]: d } }));
    },
    connected: (path, ep) => {
      void refreshDelivery(ep);
      publishLanes(path);
      // Whatever happened in the gap is gone: read everything this daemon owns, once.
      trust(path, ep);
      setup(path, ep);
      // An older daemon has no record; the chip then reads the warnings alone, as before.
      void readSetupRecord(ep).then((r) => set((s) => ({ setupRun: { ...s.setupRun, [path]: r } })), () => undefined);
      for (const lid of lanesOf(path)) void names.register(lid);
      void prune(path, ep);
      void poll(path);
      // Through `sessionsChanged`, not straight into the project: what ended in the gap — a turn,
      // a session and the background agents it took with it — is what a reconnect is for.
      void get<Session[]>(ep, "/api/sessions").then((sessions) => sessionsChanged(path, sessions), () => undefined);
      for (const lid of lanesOf(path)) {
        lane(lid, (l) => ({ reviewRevision: (l.reviewRevision ?? 0) + 1 }));
        gitSoon(lid);
        soon(`jobs:${lid}`, () => getState().refreshJobs(lid));
        bindReview(lid, ep, getState().lanes[lid]?.wt);
        void refreshReview(lid, ep, getState().lanes[lid]?.wt);
      }
    },
    // The lane's Browser tab: the agent asked the daemon, the daemon asks the window that has it.
    browser: (path, ep, data) => {
      const d = (data as { data?: { id: string; lane: string; op: BrowserOp } })?.data;
      // Only for the lane on screen: another lane's page opening does not move the panel.
      const reveal = (lid: string) => { if (getState().active === lid) set({ panelTab: "browser" }); };
      if (d) void onBrowser(path, ep, (lid) => lanesOf(path).includes(lid), d, reveal);
    },
    // The review before a pull request: the daemon's record, re-read for the lane it names. A
    // review filed under no lane belongs to whoever asks, so every lane reads it.
    "reviews.changed": (path, ep, data) => {
      const only = (data as { data?: { lane?: string } })?.data?.lane;
      for (const lid of lanesOf(path)) if (!only || only === lid) void refreshReview(lid, ep, getState().lanes[lid]?.wt, true);
    },
    "delivery.changed": (_path, ep) => deliveryChanged(ep),
    "monitors.changed": (path, _ep, data) => {
      const only = (data as { data?: { lane?: string } })?.data?.lane;
      for (const lid of lanesOf(path)) if (!only || only === lid) soon(`jobs:${lid}`, () => getState().refreshJobs(lid));
    },
    lagged: (path, ep) => on.connected(path, ep, undefined),
    "dev.changed": (path) => {
      const lid = getState().active;
      if (lid && getState().lanes[lid]?.project === path) soon(`dev:${lid}`, () => getState().refreshDev(lid));
    },
    sessions: (path, _ep, data) => {
      const list = (data as { data?: Session[] })?.data;
      if (Array.isArray(list)) sessionsChanged(path, list);
    },
    "tree.changed": checkoutChanged(true),
    "git.changed": checkoutChanged(false),
    "worktrees.changed": checkoutChanged(false),
  };

  /// One event stream per project: approvals that need an answer, mainly.
  function watch(path: string, ep: Endpoint) {
    watchers.get(path)?.close();
    const stream = openStream(
      url(ep, "/api/events"),
      ep.token,
      (events) => {
        for (const e of events) on[e.event]?.(path, ep, e.data);
      },
      () => {
        if (watchers.get(path) !== stream) return;
        watchers.delete(path);
        // Reconnect through `endpoint`, which respawns a daemon that died rather than knocking
        // on its port forever. Stops when the project is closed.
        setTimeout(() => {
          if (!getState().projects[path] || watchers.has(path)) return;
          lost(path, ep);
          void endpoint(path).catch(() => undefined);
        }, 1000);
      },
    );
    watchers.set(path, stream);
  }

  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  /// Once, shortly: several events about one thing are one read.
  function soon(key: string, run: () => unknown) {
    if (timers.has(key)) return;
    timers.set(
      key,
      setTimeout(() => {
        timers.delete(key);
        void run();
      }, 300),
    );
  }

  /// Whether a send waits rather than starting a turn now: words typed into a running turn join it,
  /// a busy lane queues them, and a project another session is writing holds them back.
  async function heldBack(lid: string, l: Lane, m: { prompt: string; attachments: Attachment[]; references: FileReference[]; system?: string; ownsDraft: boolean }): Promise<boolean> {
    // `/login` is not a command a chat turn can run; the agent's own sign-in runs in the terminal.
    if (m.prompt.trim() === "/login" && signIn(lid, l.agent ?? "claude")) return (lane(lid, { draft: "" }), true);
    if (await steered(lid, l, m.prompt, m)) return true;
    // While a message waits for the project, a new one goes behind it — even in the moment after
    // the project frees and before the waiting one is sent — so they arrive in the order typed.
    if (l.running || l.submitting || (l.waiting && draining !== lid)) {
      lane(lid, { queued: [...l.queued, { id: id(), text: m.prompt, attachments: m.attachments, references: m.references, system: m.system }], ...(m.ownsDraft ? { draft: "", attachments: [], references: [] } : {}) });
      save(getState());
      return true;
    }
    return sharedTreeBusy(lid, l, m);
  }

  /// A chat lane's app runs without anyone typing `pnpm dev`, as it does in Lovable — but only in a
  /// trusted project: starting it runs the project's own code, which an untrusted project's chat
  /// asks for with a button instead. Once per lane per launch, never in another lane's place, and
  /// never again in a lane whose person stopped it.
  const startedOnItsOwn = new Set<string>();
  function startAppOnItsOwn(lid: string) {
    const s = getState(), l = s.lanes[lid];
    if (!l || l.interface === "terminal" || !s.trusted[l.project] || startedOnItsOwn.has(lid)) return;
    // Stopped in any chat of the project counts: there is one dev server, and the person said no.
    if ((s.projects[l.project]?.lanes ?? []).some((other) => s.lanes[other]?.devStopped)) return;
    if (!l.dev || l.dev.running || l.dev.elsewhere || !l.dev.detected) return;
    startedOnItsOwn.add(lid);
    void getState().dev(lid, true);
  }
  /// The first time a chat lane's app is up, the panel opens on it: the app is what a builder came
  /// to see. Once per lane, so closing it is not undone by the next status.
  const broughtForward = new Set<string>();
  function bringAppForward(lid: string) {
    const s = getState(), l = s.lanes[lid];
    if (!l || l.interface === "terminal" || s.active !== lid || broughtForward.has(lid)) return;
    if (!l.dev?.running || l.dev.elsewhere || !l.dev.url) return;
    broughtForward.add(lid);
    set({ panelTab: "preview" });
  }

  /// Another session writing this lane's files is not something a first-time builder can act on,
  /// and the daemon refuses a second writer. A new chat takes its own copy of the project and
  /// goes straight on; one with a conversation keeps its message and sends it, by itself, once the
  /// other session is done — checking again every few seconds through the queue.
  const TREE_RECHECK_MS = 3000;
  async function sharedTreeBusy(lid: string, l: Lane, m: { prompt: string; attachments: Attachment[]; references: FileReference[]; system?: string; ownsDraft: boolean }): Promise<boolean> {
    if (l.isolated) return false;
    const ep = await endpoint(l.project).catch(() => undefined);
    const busy = ep && await get<{ busy: boolean; who?: string }>(ep, "/api/chat/busy", { lane: lid, wt: l.wt }).catch(() => undefined);
    if (!busy?.busy) {
      if (getState().lanes[lid]?.waiting) lane(lid, { waiting: undefined });
      return false;
    }
    // Nothing said yet, so nothing tied to this folder: its own copy costs nothing.
    if (!l.known) { lane(lid, { isolated: true, waiting: undefined }); return false; }
    // The message `drain` just took goes back where it was; one typed now goes behind the others.
    const message = { id: id(), text: m.prompt, attachments: m.attachments, references: m.references, system: m.system };
    const front = draining === lid;
    const already = !!l.waiting;
    lane(lid, (now) => ({ waiting: busy.who ?? "terminal", queued: front ? [message, ...now.queued] : [...now.queued, message], ...(m.ownsDraft ? { draft: "", attachments: [], references: [] } : {}) }));
    save(getState());
    // One recheck at a time: each held send scheduling its own would multiply them.
    if (front || !already) setTimeout(() => { if (getState().lanes[lid]?.waiting) drain(lid); }, TREE_RECHECK_MS);
    return true;
  }

  /// The lane whose queued message `drain` is sending right now, so a hold puts it back in front.
  let draining: string | undefined;

  /// A turn ended — any way at all — or the lane's terminal came up. What was queued goes next.
  function drain(lid: string) {
    const l = getState().lanes[lid];
    if (!l || !l.queued.length) return;
    // The CLI queues typed input itself; anything else waits for the turn to end.
    if (l.running || l.submitting || l.disconnected || l.receipt || l.queued[0].failed) return;
    const [next, ...rest] = l.queued;
    lane(lid, { queued: rest });
    draining = lid;
    const sent = getState().send(lid, next.text, next.attachments, next.system, next.references);
    void sent.finally(() => { if (draining === lid) draining = undefined; });
  }

  const gitTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /// Read git again shortly: a save is several events, and a turn is many.
  function gitSoon(lid: string) {
    if (gitTimers.has(lid)) return;
    gitTimers.set(
      lid,
      setTimeout(() => {
        gitTimers.delete(lid);
        if (getState().active === lid) void getState().refreshGit(lid);
      }, 300),
    );
  }

  /// Drops the cards the daemon no longer holds. `poll` only adds, and a card withdrawn while the
  /// window was away (asleep, a daemon restart) sent its `withdrawn` into the gap: it stayed on
  /// screen with live buttons, and Approve on a plan said "no longer waiting". Only cards held
  /// before the read are judged, so one that arrives during it is never taken for a stale one.
  async function prune(path: string, ep: Endpoint) {
    const before = new Set(lanesOf(path).flatMap((lid) => getState().lanes[lid]?.pending.map((p) => p.id) ?? []));
    if (!before.size) return;
    const open = await get<Pending[]>(ep, "/api/approve/open").catch(() => undefined);
    if (!open) return; // A daemon without the route keeps what it showed, as before.
    const held = new Set(open.map((p) => p.id));
    const stale = (id: string) => before.has(id) && !held.has(id);
    for (const lid of lanesOf(path)) lane(lid, (l) => (l.pending.some((p) => stale(p.id)) ? { pending: l.pending.filter((p) => !stale(p.id)) } : {}));
  }

  /// Questions waiting for a lane. The daemon hands each out once, so they are kept here.
  async function poll(path: string, only?: string) {
    const p = getState().projects[path];
    if (!p?.endpoint) return;
    for (const lid of p.lanes) {
      if (only && only !== lid) continue;
      const l = getState().lanes[lid];
      if (!l) continue;
      try {
        const got = await get<Pending[]>(p.endpoint, "/api/approve/poll", { lane: lid, session: l.session });
        if (got.length) {
          lane(lid, (l) => ({ pending: [...l.pending, ...got.filter((g) => !l.pending.some((x) => x.id === g.id))] }));
          for (const p of got) announceCard(lid, p);
        }
      } catch {
        // The next `pending` or reconnect asks again.
      }
    }
  }

  const follows = new Map<string, Stream>();
  const retries = new Map<string, number>();
  /// What a live batch of a terminal lane's transcript says about whether it is working: a turn
  /// that opened is running whatever Claude Code's pid file says, and one that closed is idle
  /// unless the pid file says busy — a file that never said busy sends no event to say idle.
  function transcriptSays(l: Lane, frames: Frame[]): { patch: Partial<Lane>; settled: boolean } {
    const lifecycle = frames.filter((f) => f.op === "open" || f.op === "close").at(-1)?.op;
    if (lifecycle === "close") {
      const s = sessionForLane(l, getState().projects[l.project]?.sessions);
      if (s?.busy) return { patch: { transcriptOpen: false }, settled: false };
      return { patch: { transcriptOpen: false, running: false, pending: [] }, settled: l.running };
    }
    if (lifecycle === "open") return { patch: { transcriptOpen: true, running: true }, settled: false };
    return { patch: {}, settled: false };
  }

  /// A session that ended took its background agents with it, and has no turn open whatever its
  /// transcript was last seen doing.
  function forgetEnded(lid: string, l: Lane) {
    if (l.conv.background) lane(lid, (now) => ({ conv: { turns: now.conv.turns } }));
    if (l.transcriptOpen) lane(lid, { transcriptOpen: false });
  }

  /// A turn that ended while it was being watched: its lane, how long, and what the checks said.
  /// Nothing for a turn the person stopped — they were there.
  function announceEnd(lid: string, key: string | null) {
    const l = getState().lanes[lid];
    if (!l) return;
    const turns = l.conv.turns;
    const t = (key ? turns.find((x) => x.key === key) : undefined) ?? turns.at(-1);
    if (t) track("turn_finished", { agent: l.agent ?? "claude", surface: l.interface, gate: t.gate?.status ?? "none", files: t.files.length, committed: !!t.commit, ms: t.ms, cost_usd: t.usage?.cost });
    const said = t && endBanner(t);
    if (said) void notify(l.title, said);
  }

  function announceStop(lid: string, why: string) {
    const l = getState().lanes[lid];
    if (!l) return;
    track("turn_failed", { agent: l.agent ?? "claude", surface: l.interface });
    void needsYou(l.title, `Stopped: ${why.split("\n")[0].slice(0, 140)}`);
  }

  /// What a batch of live records says to the person: cards, turns that ended, a turn that stopped.
  function announce(lid: string, live: { card?: Pending; fact?: Fact; fatal?: string }[]) {
    for (const x of live) {
      if (x.card) announceCard(lid, x.card);
      if (x.fact?.kind === "turn.ended") announceEnd(lid, x.fact.turn);
    }
    const fatal = [...live].reverse().find((x) => x.fatal)?.fatal;
    if (fatal) announceStop(lid, fatal);
  }

  /// A card the person has to answer, announced once whichever way it reached the window.
  const announced = new Set<string>();
  function announceCard(lid: string, p: Pending) {
    if (announced.has(p.id)) return;
    announced.add(p.id);
    track("approval_shown", { tool: p.tool.startsWith("mcp__") ? "mcp" : p.tool, agent: getState().lanes[lid]?.agent ?? "claude" });
    const title = `${getState().lanes[lid]?.title ?? "A lane"} is waiting for you`;
    void needsYou(title, p.tool === "AskUserQuestion" ? "The agent asked a question." : p.tool === "BrowserChoice" ? "The agent wants to use a browser. Choose where this lane browses." : `Allow ${p.tool}${p.command ? `: ${p.command.slice(0, 80)}` : ""}?`);
  }

  /// Whose transcripts Oya Factory follows: Claude's anywhere, and a Codex, Antigravity or OpenCode terminal's —
  /// their chat lanes are Oya Factory's own stream, read from the agent directly.
  function followable(l: Lane): boolean {
    return (l.agent ?? "claude") === "claude" || (l.interface === "terminal" && !!l.agent);
  }

  /// Follow a lane's transcript for as long as the lane is open: every turn, as the CLI writes
  /// it, with Oya Factory's facts about it — the files, the checks, the commit. A session nobody has
  /// typed into has no transcript yet; that is a wait, retried, never an error on screen.
  async function follow(lid: string) {
    const l = getState().lanes[lid];
    if (!l?.session || (l.interface !== "terminal" && !l.elsewhere) || follows.has(lid) || !followable(l) || !l.known) return;
    let ep: Endpoint;
    try {
      ep = await endpoint(l.project);
    } catch (e) {
      lane(lid, { error: String(e) });
      return;
    }
    if (follows.has(lid) || !getState().lanes[lid]) return;
    let missing = false;
    let fresh = true;
    // Records before `caught-up` are the replay; only what arrives after it is news.
    let live = false;
    const stream = openStream(
      url(ep, "/api/session/tail", { id: l.session, from: 0, ops: 1, wt: l.wt, agent: l.agent ?? "claude" }),
      ep.token,
      (events) =>
        { const currentEndpoint = getState().projects[l.project]?.endpoint; if (follows.get(lid) !== stream) return;
          // The endpoint or the lane's scope changed under a live stream. Dropping its batch lost
          // those records for good — the daemon's cursor had already moved past them, so a turn's
          // close could vanish and leave the lane busy. Start over instead: `follow` replays from 0.
          if (childScope(getState().lanes[lid]) !== childScope(l) || currentEndpoint?.port !== ep.port || currentEndpoint.token !== ep.token) { stream.close(); follows.delete(lid); void follow(lid); return; } const ended: (string | null)[] = []; let settled = false; lane(lid, (l) => {
          // A replay starts over: what an earlier stream folded is let go once this one speaks,
          // not before, so a retry that fails does not blank the turns on screen.
          let conv = fresh && events.some((e) => e.event === "turn") ? empty : l.conv;
          if (conv === empty) fresh = false;
          let patch: Partial<Lane> = {};
          for (const e of events) {
            if (e.event === "turn") {
              conv = applyFrames(conv, e.data as Frame[]);
              if (live) {
                const said = transcriptSays(l, e.data as Frame[]);
                patch = { ...patch, ...said.patch };
                settled ||= said.settled;
              }
            }
            else if (e.event === "fact") {
              conv = applyFact(conv, e.data as Fact);
              if (live && (e.data as Fact).kind === "turn.ended") ended.push((e.data as Fact).turn);
            }
            else if (e.event === "fatal") {
              missing = true;
              conv = { turns: conv.turns };
              patch.observation = inactiveObservation(patch.observation ?? l.observation);
              patch.subagents = disconnectedChildren({ ...l, ...patch });
            }
            // The process is gone, and its subagents with it. Claude's lanes also hear this from
            // the session list; Codex's and Antigravity's have only this to say it.
            else if (e.event === "subagents") patch.subagents = { ...(e.data as ChildSnapshot), scope: childScope(l), connected: true };
            else if (e.event === "observation") patch.observation = e.data as Observation;
            else if (e.event === "truncated") patch.historyTruncated = true;
            else if (e.event === "ended") {
              conv = { turns: conv.turns };
              patch = { ...patch, running: false, transcriptOpen: false, pending: [], subagents: disconnectedChildren({ ...l, ...patch }, true) };
              patch.observation = inactiveObservation(patch.observation ?? l.observation);
            }
            else if (e.event === "caught-up") {
              live = true;
              patch = { ...patch, loaded: true, known: true, error: undefined };
              // A turn the replay left open is running now. A Codex or Antigravity terminal names
              // its conversation only once the first prompt is sent, so its follow always starts
              // mid-turn, and the `open` arrived in the replay where nothing marks the lane busy.
              // A process that died mid-turn is closed by the daemon, which ends this again.
              const last = conv.turns.at(-1);
              if (last && !last.closed) patch = { ...patch, transcriptOpen: true, running: true };
              // A replay rebuilds the background agents from the transcript; a session that has
              // ended wrote no notification for the ones it took with it.
              const s = sessionForLane(l, getState().projects[l.project]?.sessions);
              if (sessionEnded(l, s) && conv.background) conv = { turns: conv.turns };
              // Back to a healthy stream: the next blip waits a second, not the ceiling.
              retries.delete(lid);
            }
          }
          return { ...patch, conv };
        }); for (const key of ended) announceEnd(lid, key); if (settled) { gitSoon(lid); drain(lid); } },
      (error) => {
        if (follows.get(lid) !== stream) return;
        follows.delete(lid);
        lane(lid, (current) => ({ subagents: disconnectedChildren(current) }));
        const now = getState().lanes[lid];
        if (!now) return;
        if (now.known) save(getState());
        // A network failure is the daemon gone: forget its address so the next use restarts it.
        // An answer that refused (a checkout removed outside Oya Factory) is said, not retried blind.
        const network = !!error && /fetch|network|load failed/i.test(error);
        if (network) lost(l.project, ep);
        else if (error && !missing) lane(lid, { error: `Could not follow this conversation: ${error}` });
        const tries = (retries.get(lid) ?? 0) + 1;
        retries.set(lid, tries);
        // Not there yet is normal for a session that has not said anything. Still not there, for
        // one Oya Factory has already seen, is not a wait — the pane sat empty saying nothing while this
        // retried every two seconds forever. It keeps looking, and says why it has nothing.
        if (missing && now.known && tries === 5)
          lane(lid, { error: `Oya Factory cannot find this conversation's transcript ${({ codex: "under ~/.codex/sessions", antigravity: "under ~/.gemini/antigravity-cli/conversations", opencode: "in OpenCode's database" } as Record<string, string>)[l.agent ?? ""] ?? "under ~/.claude/projects"}. It keeps looking; if the folder was moved or renamed, open the conversation from History.` });
        // Not written yet is a wait; anything else backs off, to a ceiling.
        const wait = missing ? 2000 : Math.min(30_000, 1000 * 2 ** Math.min(tries, 5));
        setTimeout(() => void follow(lid), wait);
      },
    );
    follows.set(lid, stream);
  }

  /// Words typed while a turn runs join it, as they do in the CLI. Claude and Codex take them
  /// mid-turn; the runtime says whether they landed, and what did not (the turn was already
  /// finishing, an Antigravity or OpenCode turn, attachments, a message of Oya Factory's own) is queued as before.
  async function steered(lid: string, l: Lane, prompt: string, with_: { attachments: Attachment[]; references: FileReference[]; system?: string; ownsDraft: boolean }): Promise<boolean> {
    const ep = getState().projects[l.project]?.endpoint;
    const plain = !with_.attachments.length && !with_.references.length && !with_.system && !prompt.trim().startsWith("/");
    if (!ep || !l.running || l.submitting || !l.managed || oneShot(l.agent) || l.queued.length || !plain) return false;
    try {
      if (!(await post<{ ok?: boolean }>(ep, "/api/chat/control", { lane: lid, method: "steer", prompt })).ok) return false;
    } catch { return false; }
    if (with_.ownsDraft) lane(lid, (now) => composerAfterSend(now, l, true, with_));
    save(getState());
    return true;
  }

  /// One source feeds a chat lane's conversation: the transcript follower while the session runs
  /// outside Oya Factory, the chat stream otherwise. Both used to run on a lane opened from History, and
  /// each reset the conversation on its first batch and set `running` by its own lights — so the
  /// lane could read busy forever while the chat stream said idle, and queue every message.
  function chatSource(lid: string) {
    const l = getState().lanes[lid];
    if (!l || l.interface === "terminal") return;
    if (l.elsewhere) {
      chats.get(lid)?.close();
      chats.delete(lid);
      void follow(lid);
    } else {
      follows.get(lid)?.close();
      follows.delete(lid);
      void listen(lid);
    }
  }

  const chats = new Map<string, Stream>();
  /** Reconnects of a lane's chat stream since it last caught up, for the backoff. */
  const listenTries = new Map<string, number>();
  const LISTEN_FIRST_MS = 1500, LISTEN_CEILING_MS = 30_000;
  const connecting = new Set<string>();
  /// A chat lane's live subagents, for the same panes a terminal lane draws. Keyed to the session
  /// it reads, because a new chat learns its id only during its first turn.
  const kids = new Map<string, { session: string; stream: Stream }>();
  function syncChildren(lid: string, ep: Endpoint) {
    const l = getState().lanes[lid];
    const had = kids.get(lid);
    if (!l?.known || !l.session || l.interface === "terminal" || !chats.has(lid)) { had?.stream.close(); kids.delete(lid); return; }
    if (had?.session === l.session) return;
    had?.stream.close();
    const scope = childScope(l);
    const stream = openStream(url(ep, "/api/session/subagents", { id: l.session, agent: l.agent, lane: lid, wt: l.wt }), ep.token, (events) => {
      if (kids.get(lid)?.stream !== stream) return;
      const latest = events.filter((e) => e.event === "subagents").at(-1);
      if (latest) lane(lid, { subagents: { ...(latest.data as ChildSnapshot), scope, connected: true } });
    }, () => {
      if (kids.get(lid)?.stream !== stream) return;
      kids.delete(lid);
      lane(lid, (current) => ({ subagents: disconnectedChildren(current) }));
      // The chat stream's own reconnect brings this back; on its own it retries once a chat is up.
      setTimeout(() => { if (chats.has(lid)) syncChildren(lid, ep); }, 2000);
    });
    kids.set(lid, { session: l.session, stream });
  }
  async function listen(lid: string) {
    if (chats.has(lid) || connecting.has(lid)) return;
    const l = getState().lanes[lid];
    if (!l || l.interface === "terminal" || l.elsewhere) return;
    connecting.add(lid);
    try {
      const ep = await endpoint(l.project);
      if (!getState().lanes[lid] || getState().lanes[lid].interface === "terminal" || getState().lanes[lid].elsewhere) return;
      let caughtUp = false;
      const stream = openStream(url(ep, "/api/chat/events", { lane: lid, after: l.cursor ?? 0, session: l.known ? l.session : undefined, provider: l.agent, wt: l.wt }), ep.token, (events) => {
        let idle = false;
        const previousSession = getState().lanes[lid]?.session;
        // Only what arrives after `caught-up` is news; the backlog before it was already seen. Each
        // is kept with whether it arrived live, and sorted out once the batch is folded.
        const seen: { live: boolean; card?: Pending; fact?: Fact; fatal?: string }[] = [];
        lane(lid, (current) => {
          let conv = current.conv;
          const patch: Partial<Lane> = {};
          let cursor = current.cursor ?? 0;
          for (const incoming of events) {
            if (incoming.event === "caught-up") {
              caughtUp = true;
              listenTries.delete(lid);
              patch.loaded = true;
              patch.disconnected = false;
              clearConnectionError(current, patch);
              if (current.managed || cursor) patch.running = !!(incoming.data as { running?: boolean }).running;
              if (!patch.running) idle = true;
              continue;
            }
            if (incoming.event !== "record") continue;
            const e = incoming.data as { seq: number; event: string; data: unknown };
            if (e.seq <= cursor) continue;
            if (cursor === 0) conv = empty;
            cursor = e.seq;
            // Only a turn Oya Factory accepted makes the lane Oya Factory's to drive. A transcript snapshot is
            // a reading, and marking that "managed" hid a later outside `--resume` for good.
            if (e.event === "accepted") {
              patch.managed = true;
              patch.running = true;
              patch.error = undefined;
              const id = (e.data as { id: string }).id;
              Object.assign(patch, acceptedReceipt(current, id));
            } else if (e.event === "snapshot") {
              conv = restoreTranscript(conv, (e.data as { frames: Frame[] }).frames);
            } else if (e.event === "append") {
              const frames = (e.data as { frames: Frame[] }).frames;
              Object.assign(patch, sessionPatch(frames));
              conv = appendTranscript(interrupt(conv), frames.filter((f) => f.op !== "session"));
            } else if (e.event === "turn") {
              const frames = e.data as Frame[];
              Object.assign(patch, sessionPatch(frames));
              conv = applyFrames(conv, frames.filter((f) => f.op !== "session"));
            } else if (e.event === "request") {
              const p = e.data as Pending;
              patch.pending = [...(patch.pending ?? current.pending).filter((x) => x.id !== p.id), p];
              seen.push({ live: caughtUp, card: p });
            } else if (e.event === "resolved") {
              Object.assign(patch, resolvedQuestion(current, patch, e.data as { id: string; answered?: boolean; answer?: unknown }));
            } else if (e.event === "capabilities") {
              const c = e.data as { models?: Lane["models"]; commands?: { name: string }[] };
              patch.models = c.models;
              patch.commands = c.commands?.map((c) => c.name);
              rememberCommands(current.agent, patch.commands);
            } else if (e.event === "fact") {
              conv = applyFact(conv, e.data as Fact);
              seen.push({ live: caughtUp, fact: e.data as Fact });
            } else if (e.event === "fatal") {
              patch.error = String(e.data);
              seen.push({ live: caughtUp, fatal: String(e.data) });
            }
            else if (e.event === "idle") {
              patch.running = false;
              patch.pending = [];
              idle = true;
              // Idle is the end of every way a turn can end; one the daemon could not close (an
              // older journal, a stream that broke before `close`) is closed here, not left ticking.
              conv = interrupt(conv);
            }
          }
          return { ...patch, conv, cursor };
        });
        announce(lid, seen.filter((x) => x.live));
        const now = getState().lanes[lid];
        if (now?.known && now.session !== previousSession) void names.register(lid);
        if (now?.known && now.session && kids.get(lid)?.session !== now.session) syncChildren(lid, ep);
        if (now?.managed) { follows.get(lid)?.close(); follows.delete(lid); }
        if (idle || events.some((e) => e.event === "record" && ["accepted", "capabilities"].includes((e.data as { event: string }).event))) save(getState());
        if (idle && caughtUp) { gitSoon(lid); drain(lid); }
      }, (error) => {
        if (chats.get(lid) !== stream) return;
        chats.delete(lid);
        kids.get(lid)?.stream.close(); kids.delete(lid);
        if (!getState().lanes[lid]) return;
        // `follow`'s rule. Only a dropped connection means the daemon is gone and its address
        // should be forgotten; a refusal (a journal that will not load) is said once, and it was
        // retried every 1.5 s for good with the endpoint forgotten each time, so Stop and answers
        // did nothing while the composer read "Reconnecting".
        const network = !error || /fetch|network|load failed/i.test(error);
        if (network) lost(l.project, ep);
        // The composer already says "Reconnecting — your draft is saved"; a banner beside it said it again.
        lane(lid, { disconnected: true, ...(network ? {} : { error: `Couldn’t follow this conversation: ${error}` }) });
        const tries = (listenTries.get(lid) ?? 0) + 1;
        listenTries.set(lid, tries);
        setTimeout(() => void listen(lid), Math.min(LISTEN_CEILING_MS, LISTEN_FIRST_MS * 2 ** Math.min(tries - 1, 5)));
      });
      chats.set(lid, stream);
      // Every way a chat stream is closed — a lane closed, an interface switched, a reconnect —
      // closes its subagent stream with it.
      const closeChat = stream.close.bind(stream);
      stream.close = () => { closeChat(); kids.get(lid)?.stream.close(); kids.delete(lid); };
      syncChildren(lid, ep);
    } catch (error) {
      lane(lid, { disconnected: true, error: String(error) });
      setTimeout(() => void listen(lid), 2000);
    } finally { connecting.delete(lid); }
  }

  return {
    ...load(),
    chatInterface: (() => { try { return localStorage.getItem("keel.chat-interface") === "terminal" ? "terminal" : "chat"; } catch { return "chat"; } })(),
    setChatInterface(value) {
      set({ chatInterface: value });
      try { localStorage.setItem("keel.chat-interface", value); } catch { /* current session still works */ }
    },
    async switchInterface(lid, value) {
      const l = getState().lanes[lid];
      if (!l || l.interface === value) return;
      if (l.running || l.submitting || l.receipt) { lane(lid, { error: "Stop the active turn and resolve any unconfirmed submission before switching interfaces." }); return; }
      // Codex and Antigravity name their conversation on the first message; the daemon finds it
      // on disk (`discover.rs`). Before that there is nothing for the chat view to resume.
      if (l.interface === "terminal" && l.agent !== "claude" && !l.known) {
        lane(lid, { error: `This ${agentName(l.agent)} terminal has no conversation yet. Send it a message, then switch.` }); return;
      }
      if (l.interface === "terminal" && l.agent !== "claude" && terminalConnected(lid)) {
        lane(lid, { submitting: true, error: undefined });
        try { await exitTerminal(lid); }
        catch (error) { lane(lid, { error: String(error) }); return; }
        finally { lane(lid, { submitting: false }); }
        const current = getState().lanes[lid];
        if (!current || current.running || current.receipt || current.interface !== "terminal") return;
      }
      const ep = await endpoint(l.project);
      if (l.interface !== "terminal") {
        const current = getState().lanes[lid];
        if (!current || current.running || current.submitting || current.receipt) return;
        try { await post(ep, "/api/chat/control", { lane: lid, method: "close" }); }
        catch (error) { lane(lid, { error: String(error) }); return; }
      }
      follows.get(lid)?.close(); follows.delete(lid);
      chats.get(lid)?.close(); chats.delete(lid);
      lane(lid, { interface: value, conv: empty, observation: undefined, attention: undefined, historyTruncated: undefined, cursor: 0, loaded: false, error: undefined });
      save(getState());
      getState().load(lid);
    },
    settings: false,
    creating: false,
    asking: null,
    renaming: null,
    shortcuts: false,
    extensions: false,
    trusted: {},
    trustRequest: null,
    setup: {},
    setupRun: {},
    moving: null,
    readiness: {},
    handed: {},
    opened: [],

    connected(lid) {
      const l = getState().lanes[lid];
      if (!l?.queued.length) return;
      const [next, ...rest] = l.queued;
      lane(lid, { queued: rest });
      void getState().send(lid, next.text, next.attachments, next.system, next.references);
      if (rest.length) setTimeout(() => getState().connected(lid), 500);
    },

    async prepare(lid) {
      const l = getState().lanes[lid];
      if (!l) return undefined;
      const ep = await endpoint(l.project);
      // A lane on its own branch gets its checkout before the agent starts in it.
      if (l.isolated && !l.wt) {
        const onDisk = await get<{ name: string }[]>(ep, "/api/worktree").catch(() => []);
        const taken = new Set([...onDisk.map((w) => w.name), ...Object.values(getState().lanes).map((x) => x.wt)]);
        let name = "lane-" + id().slice(0, 4);
        while (taken.has(name)) name = "lane-" + id().slice(0, 4);
        try {
          const wt = (await post<{ name: string }>(ep, "/api/worktree/create", { name })).name;
          lane(lid, { wt, title: l.title === "New branch" ? `keel/${wt}` : l.title });
          save(getState());
          return { ep, wt };
        } catch (e) {
          // 412: the folder has nothing to branch from (no git, or no commit yet). The lane works in
          // the folder itself; the status bar says "not a git repository" and Git offers to init.
          if (e instanceof HttpError && e.status === PRECONDITION_FAILED) {
            lane(lid, { isolated: false, title: l.title === "New branch" ? "New lane" : l.title });
            save(getState());
            return { ep, wt: undefined };
          }
          lane(lid, { error: `Could not make this lane's branch: ${e instanceof Error ? e.message : e}` });
          return undefined;
        }
      }
      return { ep, wt: l.wt };
    },
    ensure: (path) => endpoint(path),

    async openProject(path, offer = false) {
      const fresh = !getState().projects[path];
      if (fresh) {
        set((s) => ({
          order: [...s.order, path],
          projects: { ...s.projects, [path]: { path, name: basename(path), lanes: [] } },
        }));
      }
      // Asked before any lane exists: a terminal lane starts its agent the moment it is selected,
      // and an agent running in the folder is the one thing a move has to wait for.
      // ponytail: one offer at a time; a second folder dropped while one is open opens where it is, and keeps the menu item.
      if (offer && fresh && !getState().moving && !declined().includes(path) && !(await invoke<boolean>("in_workspace", { path }).catch(() => true))) {
        save(getState());
        const ep = await endpoint(path).catch(() => undefined);
        const plan = ep && (await get<MovePlan>(ep, "/api/project/move", { opened: path }).catch(() => undefined));
        // A folder that can never move (a submodule, another disk) opens without a word.
        if (plan && !plan.refusal) return set({ moving: { from: path, to: plan.to, phase: "offer", auto: true } });
        // Nor does one that is only busy right now: the offer was never made, so nothing is refused.
        if (plan?.refusal && !structural(plan.refusal) && !momentary(plan.refusal)) return set({ moving: { from: path, to: plan.to, phase: "refused", refusal: plan.refusal, auto: true } });
      }
      openLane(path);
      await endpoint(path).catch(() => undefined);
    },

    async offerMove(path) {
      const ep = await endpoint(path).catch(() => undefined);
      if (!ep) return;
      const plan = await get<MovePlan>(ep, "/api/project/move", { opened: path }).catch((e) => ({ from: path, to: path, refusal: { code: "rename", error: String(e) } as Refusal }));
      set({ moving: { from: path, to: plan.to, phase: plan.refusal ? "refused" : "offer", refusal: plan.refusal ?? undefined, auto: false } });
    },

    async answerMove(move) {
      const m = getState().moving;
      if (!m || m.phase !== "offer") return;
      if (!move) {
        decline(m.from);
        set({ moving: null });
        if (m.auto) openLane(m.from);
        return;
      }
      set({ moving: { ...m, phase: "moving" } });
      for (const lid of lanesOf(m.from)) await names.flush(lid);
      const ep = await endpoint(m.from).catch(() => undefined);
      let done: Moved | undefined;
      let refusal: Refusal | undefined;
      try {
        if (!ep) throw new Error("Oya Factory isn’t running for this project.");
        done = await post<Moved>(ep, "/api/project/move", undefined, { opened: m.from });
      } catch (e) {
        if (e instanceof HttpError && /^\{"code"/.test(e.message)) {
          try { refusal = JSON.parse(e.message) as Refusal; } catch { refusal = { code: "rename", error: e.message }; }
        } else if (!(await invoke<boolean>("is_dir", { path: m.from }).catch(() => true)) && (await invoke<boolean>("is_dir", { path: m.to }).catch(() => false))) {
          // The reply was lost but the folder moved: carry on from where it is.
          done = { from: m.from, to: m.to, warnings: [{ step: "history", error: "Oya Factory couldn’t confirm the steps after the move" }] };
        } else refusal = { code: "rename", error: e instanceof Error ? e.message : String(e) };
      }
      if (!done) return set({ moving: { ...m, phase: "refused", refusal } });
      decline(m.from, false);
      // Nothing of the old daemon outlives its folder: its streams, its event watch, the process.
      watchers.get(m.from)?.close();
      watchers.delete(m.from);
      for (const lid of lanesOf(m.from)) {
        follows.get(lid)?.close(); follows.delete(lid);
        chats.get(lid)?.close(); chats.delete(lid);
        retries.delete(lid);
      }
      await invoke("close_project", { path: m.from }).catch(() => undefined);
      set((s) => rekey(s, m.from, done.to));
      useEditorFiles.setState((s) => ({ files: rekeyDrafts(s.files, m.from, done.to) as typeof s.files }));
      save(getState());
      set({ moving: { ...m, to: done.to, phase: "moved", warnings: done.warnings } });
      const active = getState().active;
      if (m.auto || !active || getState().lanes[active]?.project !== done.to) openLane(done.to);
      else getState().select(active);
      await endpoint(done.to).catch(() => undefined);
    },

    closeMove() {
      const m = getState().moving;
      set({ moving: null });
      // Offered on open and not moved: the project opens where it is, as it would have.
      if (m?.auto && m.phase === "refused") openLane(m.from);
    },

    async closeProject(path) {
      for (const lid of lanesOf(path)) if (!await names.flush(lid)) return;
      const lanes = getState().projects[path]?.lanes ?? [];
      set((s) => {
        const projects = { ...s.projects };
        delete projects[path];
        const gone = new Set(lanes);
        const drop = <T,>(m: Record<string, T>) => Object.fromEntries(Object.entries(m).filter(([k]) => k !== path));
        return {
          trusted: drop(s.trusted),
          setup: drop(s.setup),
          setupRun: drop(s.setupRun),
          readiness: drop(s.readiness),
          handed: drop(s.handed),
          order: s.order.filter((p) => p !== path),
          projects,
          lanes: Object.fromEntries(Object.entries(s.lanes).filter(([k]) => !gone.has(k))),
          // Its terminals unmount with it; left here they stay alive, hidden, for good.
          opened: s.opened.filter((x) => !gone.has(x)),
          active: gone.has(s.active ?? "") ? undefined : s.active,
        };
      });
      save(getState());
      watchers.get(path)?.close();
      watchers.delete(path);
      for (const lid of lanes) {
        closeTab(lid);
        follows.get(lid)?.close();
        follows.delete(lid);
        chats.get(lid)?.close();
        chats.delete(lid);
        retries.delete(lid);
      }
      // A start still in flight is stopped by `endpoint` when it lands and finds no project.
      await invoke("close_project", { path }).catch(() => undefined);
    },

    ...references,
    ...questionActions,
    newConversationFrom(lid) {
      const current = getState().lanes[lid];
      if (!current) return;
      const next = getState().newLane(current.project, current.isolated, current.agent, current.interface);
      lane(next, { model: current.model, effort: current.effort, mode: current.mode });
      requestChatFocus(next);
      getState().select(next);
      return next;
    },
    newLane(project, isolated = false, agent = "claude", surface) {
      const lid = id();
      set((s) => ({
        lanes: {
          ...s.lanes,
          [lid]: { id: lid, project, interface: surface ?? getState().chatInterface, session: id(), agent, known: false, naming: { revision: 0 }, title: isolated ? "New branch" : "New lane", isolated, jobs: [], queued: [], conv: empty, running: false, loaded: true, pending: [] },
        },
        projects: { ...s.projects, [project]: { ...s.projects[project], lanes: [...s.projects[project].lanes, lid], collapsed: false } },
      }));
      save(getState());
      return lid;
    },

    adoptTask(project, owner, title) {
      const lid = owner.lane;
      if (!getState().lanes[lid]) {
        set((s) => ({ lanes: { ...s.lanes, [lid]: { id: lid, project, title, interface: "chat", session: owner.session, agent: owner.provider, wt: owner.wt ?? undefined, isolated: !!owner.wt, known: true, managed: true, loaded: false, running: false, naming: { revision: 0 }, jobs: [], queued: [], pending: [], conv: empty } }, projects: { ...s.projects, [project]: { ...s.projects[project], lanes: [...s.projects[project].lanes, lid] } } }));
      }
      getState().select(lid); return lid;
    },
    adoptContinuation(source, continuation) {
      const current = getState().lanes[source];
      if (!current) throw new Error("The source lane is closed. Reopen it from History.");
      const lid = continuation.destination.lane;
      if (!getState().lanes[lid]) {
        const wt = continuation.destination.wt;
        set((s) => ({
          lanes: { ...s.lanes, [lid]: { id: lid, project: current.project, interface: "chat", session: id(), agent: continuation.destination.provider, known: false, naming: { revision: 0 }, title: `Continued: ${current.title}`, isolated: !!wt, wt, mode: current.mode ?? "acceptEdits", model: undefined, jobs: [], queued: [], conv: empty, running: false, loaded: true,
            receipt: { id: continuation.id, prompt: continuation.prompt, mode: current.mode ?? "acceptEdits", wt, attachments: [], references: [] }, pending: [] } },
          projects: { ...s.projects, [current.project]: { ...s.projects[current.project], lanes: [...s.projects[current.project].lanes, lid] } },
        }));
        if (!save(getState())) throw new Error("Could not save the continuation locally. Your server-side handoff is preserved; retry the same continuation.");
      }
      getState().select(lid);
      requestChatFocus(lid);
      return lid;
    },
    select(lid) {
      set((s) => ({ active: lid, settings: false, creating: false, extensions: false, opened: s.opened.includes(lid) ? s.opened : [...s.opened, lid], ...(s.lanes[lid]?.unseen ? { lanes: { ...s.lanes, [lid]: { ...s.lanes[lid], unseen: false } } } : {}) }));
      save(getState());
      void follow(lid);
      void listen(lid);
      gitSoon(lid);
      soon(`jobs:${lid}`, () => getState().refreshJobs(lid));
      soon(`dev:${lid}`, () => getState().refreshDev(lid));
    },

    async refreshJobs(lid) {
      const l = getState().lanes[lid];
      const ep = l && getState().projects[l.project]?.endpoint;
      if (!ep) return;
      let jobs: Job[];
      try {
        jobs = await get<Job[]>(ep, "/api/monitors", { lane: lid });
      } catch {
        return;
      }
      if (!getState().lanes[lid]) return;
      lane(lid, { jobs });
      // Acknowledged before it is delivered, by the lane that owns it: the result reaching the
      // conversation twice is worse than not reaching it at all.
      // A job with no lane belongs to whoever asks — and is delivered by whoever asks first: the
      // ack is compare-and-set, so exactly one lane carries it into its conversation.
      for (const job of jobs.filter((j) => j.finished && !j.reported && (j.lane === lid || j.lane === ""))) {
        const ok = await post<boolean>(ep, "/api/monitors/ack", { id: job.id }).catch(() => false);
        if (!ok) continue;
        const secs = Math.max(0, (job.finished ?? 0) - job.started);
        const took = secs < 60 ? `${secs}s` : `${Math.floor(secs / 60)}m${secs % 60}s`;
        const tail = job.log.slice(-80).join("\n");
        const report = `${JOB_PREFIX}${job.id} finished — exit ${job.exit ?? -1}, after ${took}.\n\n$ ${job.command}\n\n${tail || "(no output)"}`;
        void getState().send(lid, report);
      }
    },

    async stopJob(lid, jobId) {
      const l = getState().lanes[lid];
      const ep = l && getState().projects[l.project]?.endpoint;
      if (ep) await post(ep, "/api/monitors/stop", { id: jobId }).catch(() => undefined);
    },

    async refreshDev(lid) {
      const l = getState().lanes[lid];
      const ep = l && getState().projects[l.project]?.endpoint;
      if (!ep) return;
      const dev = await get<Dev>(ep, "/api/dev", { wt: l.wt }).catch(() => undefined);
      lane(lid, dev ? { dev, devUnknown: false } : { devUnknown: true });
      startAppOnItsOwn(lid);
      bringAppForward(lid);
    },

    async dev(lid, start) {
      const l = getState().lanes[lid];
      const ep = l && getState().projects[l.project]?.endpoint;
      if (!ep) return;
      lane(lid, { devStopped: !start });
      try {
        const dev = start
          ? await post<Dev>(ep, "/api/dev/start", { command: l.dev?.detected ?? null }, { wt: l.wt })
          : await post<Dev>(ep, "/api/dev/stop", {}, { wt: l.wt });
        if (dev && typeof dev === "object") lane(lid, { dev });
      } catch (e) {
        lane(lid, { error: e instanceof Error ? e.message : String(e) });
      }
      void getState().refreshDev(lid);
    },

    resume(path, session) {
      // Already open in a lane: go there. Running somewhere else: follow it, start nothing.
      const open = Object.values(getState().lanes).find((l) => l.project === path && (l.agent ?? "claude") === (session.provider ?? "claude") && l.session === session.id);
      if (open) return getState().select(open.id);
      const lid = getState().newLane(path, !!session.wt, session.provider ?? "claude");
      lane(lid, { session: session.id, wt: session.wt ?? undefined, known: true, naming: { revision: session.title_revision ?? 0, source: session.title_source }, elsewhere: session.live, title: session.title || "Untitled session", loaded: false });
      void names.register(lid);
      save(getState());
      getState().select(lid);
    },

    renameLane: (lid, name) => names.rename(lid, name),
    async closeLane(lid) {
      if (!await names.flush(lid)) return;
      closeTab(lid);
      const closing = getState().lanes[lid];
      const closingEp = closing && getState().projects[closing.project]?.endpoint;
      if (closingEp) void post(closingEp, "/api/chat/control", { lane: lid, method: "close" }).catch(() => undefined);
      chats.get(lid)?.close();
      chats.delete(lid);
      follows.get(lid)?.close();
      follows.delete(lid);
      retries.delete(lid);
      set((s) => ({ opened: s.opened.filter((x) => x !== lid) }));
      set((s) => {
        const l = s.lanes[lid];
        if (!l) return s;
        const lanes = { ...s.lanes };
        delete lanes[lid];
        const p = s.projects[l.project];
        return {
          lanes,
          projects: p ? { ...s.projects, [l.project]: { ...p, lanes: p.lanes.filter((x) => x !== lid) } } : s.projects,
          active: s.active === lid ? p?.lanes.find((x) => x !== lid) : s.active,
        };
      });
      save(getState());
      const next = getState().active;
      if (next) getState().select(next);
    },

    dismissShip(lid, key) {
      lane(lid, { shipDismissed: key });
      save(getState());
    },
    async refreshGit(lid) {
      const l = getState().lanes[lid];
      const ep = l && getState().projects[l.project]?.endpoint;
      if (!ep) return;
      try {
        const git = await get<GitStatus>(ep, "/api/git/status", { wt: l.wt });
        lane(lid, { git });
        // An open diff follows the file: read again, or closed if the file is no longer changed.
        const { viewing, viewingStaged } = getState().lanes[lid] ?? {};
        if (viewing) void getState().openDiff(lid, git.changes.some((c) => c.path === viewing && (viewingStaged === undefined || inArea(c, viewingStaged))) ? viewing : undefined, viewingStaged);
      } catch {
        // The next event reads again.
      }
    },

    async openDiff(lid, path, staged) {
      if (!path) {
        lane(lid, { viewing: undefined, viewingStaged: undefined, diff: undefined, diffError: undefined });
        return;
      }
      const l = getState().lanes[lid];
      const ep = l && getState().projects[l.project]?.endpoint;
      if (!ep) return;
      lane(lid, (l) => ({ viewing: path, viewingStaged: staged, diff: l.viewing === path && l.viewingStaged === staged ? l.diff : undefined, diffError: undefined }));
      try {
        const d = await get<DiffResponse>(ep, "/api/git/diff", { path, wt: l.wt, staged });
        const current = getState().lanes[lid];
        if (current?.viewing === path && current.viewingStaged === staged) lane(lid, { diff: prepare(d) });
      } catch (e) {
        const current = getState().lanes[lid];
        if (current?.viewing === path && current.viewingStaged === staged) lane(lid, { diffError: `Could not read the diff: ${e instanceof Error ? e.message : e}` });
      }
    },

    async merge(lid) {
      const l = getState().lanes[lid];
      const ep = l && getState().projects[l.project]?.endpoint;
      if (!ep || !l.wt || !await names.flush(lid)) return;
      lane(lid, { nameLocked: true });
      try {
        // `--no-ff` into the branch the lane was cut from; a dirty project or a conflict refuses
        // and leaves the lane as it was.
        await post(ep, "/api/worktree/finish", { name: l.wt, message: l.title }, { lane: lid });
        await getState().closeLane(lid);
      } catch (e) {
        const why = e instanceof Error ? e.message : String(e);
        // The checkout is already gone — merged and then a branch delete refused, or removed by
        // hand. Nothing is left to merge, and the lane must not be stuck in the sidebar for good.
        if (/^no lane /.test(why)) return await getState().closeLane(lid);
        lane(lid, { error: why });
      } finally { lane(lid, { nameLocked: false }); }
    },

    async discard(lid, force) {
      const l = getState().lanes[lid];
      const ep = l && getState().projects[l.project]?.endpoint;
      if (!l) return;
      if (!l.wt) {
        await getState().closeLane(lid);
        return;
      }
      if (!ep || !await names.flush(lid)) return;
      lane(lid, { nameLocked: true });
      try {
        await post(ep, "/api/worktree/discard", { name: l.wt, force }, { lane: lid });
        await getState().closeLane(lid);
      } catch (e) {
        const why = e instanceof Error ? e.message : String(e);
        if (/^no lane /.test(why)) return await getState().closeLane(lid);
        // The daemon refuses a discard that would lose work and says what; that becomes the
        // question. A forced one that still fails is an error, not the same question again.
        if (force) lane(lid, { confirmDiscard: undefined, error: why });
        else lane(lid, { confirmDiscard: why });
      } finally { lane(lid, { nameLocked: false }); }
    },

    load(lid) {
      // Whatever put the lane on screen: its daemon, its conversation, its checkout's state.
      const l = getState().lanes[lid];
      if (l) void endpoint(l.project).then(() => { gitSoon(lid); void getState().refreshDev(lid); }, () => undefined);
      set((s) => (s.opened.includes(lid) ? s : { opened: [...s.opened, lid] }));
      void follow(lid);
      void listen(lid);
    },

    draft(lid, text) { lane(lid, { draft: text }); save(getState()); },

    editQueued(lid, messageId) {
      const l = getState().lanes[lid];
      const message = l?.queued.find((q) => q.id === messageId);
      if (!l || !message) return;
      if (l.draft?.trim() || l.attachments?.length || l.references?.length) {
        lane(lid, { error: "Your composer has an unsent draft. Send or clear it before editing a queued message." });
        return;
      }
      lane(lid, { draft: message.text, attachments: message.attachments, references: message.references, queued: l.queued.filter((q) => q.id !== messageId), error: undefined });
      save(getState());
    },
    removeQueued(lid, messageId) {
      // Nothing left to send is nothing left to wait for.
      lane(lid, (l) => { const queued = l.queued.filter((q) => q.id !== messageId); return { queued, ...(queued.length ? {} : { waiting: undefined }) }; });
      save(getState());
    },

    async stop(lid) {
      const l = getState().lanes[lid];
      if (l?.interface === "terminal") { interruptTerminal(lid); return; }
      const ep = l && getState().projects[l.project]?.endpoint;
      if (!ep) return;
      // Nothing queued goes next — the person pressed Stop — and nothing queued is lost either.
      lane(lid, (now) => ({ queued: [], ...backToComposer(now, now.queued.filter((q) => !q.system)) }));
      save(getState());
      try { await post(ep, "/api/chat/stop", {}, { lane: lid }); }
      catch (error) { lane(lid, { error: `Could not stop the turn: ${error}` }); }
    },

    discardReceipt(lid) {
      const r = getState().lanes[lid]?.receipt;
      if (!r) return;
      lane(lid, (now) => ({ receipt: undefined, discarded: { id: r.id, prompt: r.prompt, paths: r.attachments?.map((a) => a.path) }, running: false, error: undefined, ...backToComposer(now, now.draft === r.prompt ? [] : [{ text: r.prompt, attachments: r.attachments, references: r.references }]) }));
      save(getState());
      drain(lid);
    },

    async send(lid, prompt, attachments = [], system, references = []) {
      const l = getState().lanes[lid];
      if (!l || !prompt.trim()) return false;
      if (l.interface === "terminal") {
        if (!typeInto(lid, prompt)) lane(lid, { queued: [...l.queued, { id: id(), text: prompt, attachments, references, system }] });
        return true;
      }
      const blocked = submissionBlock(l, prompt);
      if (blocked) { lane(lid, { error: blocked }); return false; }
      const ownsDraft = isComposerSubmission(l, prompt, attachments, references);
      if (await heldBack(lid, l, { prompt, attachments, references, system, ownsDraft })) return true;
      lane(lid, { submitting: true, running: true, error: undefined });
      let submission: string | undefined;
      let submittedContext: Pick<Lane, "attachments" | "references"> = { attachments, references };
      try {
        const ready = await getState().prepare(lid);
        if (!getState().lanes[lid]) return false;
        if (!ready) throw new Error("The lane could not be prepared.");
        const receipt = l.receipt ?? makeReceipt(l, prompt, attachments, ready.wt, system, references);
        submittedContext = receipt;
        submission = receipt.id;
        lane(lid, { receipt });
        save(getState());
        // Saved after every turn, as a terminal lane's turns already are: "Saved" is what a person
        // coming from Lovable expects, and undo needs a version to go back to. Every guard on the
        // automatic commit still applies — passing checks, only this turn's files, no hooks.
        const delivery = await post<{ accepted: boolean; running: boolean }>(ready.ep, "/api/chat/send", { ...receipt, lane: lid, provider: l.agent, auto_commit: true });
        track("turn_started", { agent: l.agent ?? "claude", isolated: !!l.isolated, attachments: attachments?.length ?? 0 });
        lane(lid, (now) => ({ managed: true, receipt: undefined, running: (now.cursor ?? 0) > (l.cursor ?? 0) ? now.running : delivery.running, ...composerAfterSend(now, l, ownsDraft, submittedContext) }));
        follows.get(lid)?.close();
        follows.delete(lid);
        void listen(lid);
        return true;
      } catch (error) {
        // A receipt delivered over SSE is authoritative even if the POST response was lost.
        if (submission && getState().lanes[lid]?.receipt?.id !== submission) {
          lane(lid, (now) => ({ ...composerAfterSend(now, l, ownsDraft, submittedContext) }));
          return true;
        }
        if (isRejected(error)) {
          lane(lid, (now) => ({ running: false, receipt: undefined, error: `Message was not sent: ${error.message}. Correct it and send again.`, ...(!ownsDraft && references.length ? { queued: [{ id: id(), text: prompt, attachments, references, system, failed: true }, ...now.queued] } : {}) }));
          return false;
        }
        // The row under the composer says it and offers Send again; a banner repeating it said it twice.
        lane(lid, { running: false, draft: getState().lanes[lid]?.draft || (ownsDraft ? prompt : "") });
        return false;
      } finally { lane(lid, { submitting: false }); save(getState()); drain(lid); }
    },

    async answer(lid, p, decision, text, scope = "once") {
      const l = getState().lanes[lid];
      const ep = l && getState().projects[l.project]?.endpoint;
      if (!ep) return;
      if (p.tool === "ExitPlanMode" && !p.provider && decision === "allow") {
        // The plan-write hook ends a read-only turn. Its approval sentinel and the
        // next edit-mode turn are one handoff; a generic allow means rejection to it.
        // Hold queue draining while the answer is in flight: idle can arrive first.
        if (l.submitting) return;
        lane(lid, { submitting: true });
        try {
          const result = await post<{ ok: boolean }>(ep, "/api/approve/answer", {
            id: p.id, decision: "deny", session: p.session_id || l.session,
            rules: [], scope: "once", answer: "keel:plan-approved",
          });
          if (!result.ok) {
            // Gone from the daemon (its four minutes ran out, or the turn ended): the card can never
            // be answered, so it goes, and the banner says why rather than leaving a dead button.
            lane(lid, (now) => ({ pending: now.pending.filter((x) => x.id !== p.id), error: "This plan stopped waiting before it was approved, so nothing was built. Ask for the plan again." }));
            return;
          }
          const plan = typeof p.input.plan === "string" ? `\n\n${p.input.plan}` : "";
          lane(lid, (now) => ({
            mode: "acceptEdits", error: undefined,
            pending: now.pending.filter((x) => x.id !== p.id),
            queued: [{ id: id(), text: `Implement the plan I approved in Oya Factory. Proceed with the changes and verify them.${plan}`, attachments: [] }, ...now.queued],
          }));
        } catch (error) {
          lane(lid, { error: `Could not approve the plan: ${error}` });
        } finally {
          lane(lid, { submitting: false });
          save(getState());
          drain(lid);
        }
        return;
      }
      if (p.provider) {
        try {
          const receipt = await post<{ ok: boolean; reason?: string }>(ep, "/api/chat/control", { lane: lid, method: "answer", id: p.id, answer: { decision: p.provider === "codex" ? (decision === "allow" ? "accept" : "decline") : decision, reason: text } });
          if (!receipt.ok) throw new Error(receipt.reason ?? "That request is no longer pending.");
        }
        catch (error) { lane(lid, { error: `Could not deliver the answer: ${error}` }); }
        return;
      }
      lane(lid, (l) => ({ pending: l.pending.filter((x) => x.id !== p.id) }));
      // A question's answer travels as a `deny` whose reason is the answer; a permission carries
      // the rules that would let it through. The same bodies the Swift app sent.
      const question = text !== undefined;
      try {
        await post(ep, "/api/approve/answer", {
          id: p.id,
          decision: question ? "deny" : decision,
          session: p.session_id || l.session,
          rules: question ? [] : p.rules,
          scope: question ? "session" : scope,
          answer: text ?? "",
        });
      } catch (e) {
        // Still waiting on the other side, so the card comes back rather than vanishing.
        lane(lid, (l) => ({
          pending: l.pending.some((x) => x.id === p.id) ? l.pending : [...l.pending, p],
          error: `That answer did not reach the agent: ${e}. It is still waiting — try again.`,
        }));
      }
    },
  };
});

/** Connect consent to the existing project daemon and publish only confirmed grants. */
export const projectTrust = createTrustController({
  read: () => useStore.getState().trustRequest,
  put: (trustRequest) => useStore.setState({ trustRequest }),
  exists: (project) => !!useStore.getState().projects[project],
  ensure: (project) => useStore.getState().ensure(project),
  grant: (ep) => post(ep, "/api/permissions/trust", { trusted: true }),
  confirmed: (project) => useStore.setState((s) => s.projects[project] ? { trusted: { ...s.trusted, [project]: true } } : {}),
});

function sessionPatch(frames: Frame[]): Partial<Lane> {
  const patch: Partial<Lane> = {};
  for (const frame of frames) if (frame.op === "session") {
    patch.session = String(frame.id);
    patch.known = true;
    if (Array.isArray(frame.commands)) patch.commands = frame.commands as string[];
  }
  return patch;
}

function clearConnectionError(current: Lane, patch: Partial<Lane>) {
  if (/^(Connection interrupted\.|Couldn’t follow this conversation:)/.test(current.error ?? "") && !patch.error) patch.error = undefined;
}
