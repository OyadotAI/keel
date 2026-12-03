// Tells each project's daemon which lanes this window has open.
//
// Lanes live in this page's storage, and a paired phone has no page to ask: it reads the list
// from the daemon (`crates/keel/src/lanes.rs`), which knows only what is published here. Sent
// when the list changes and again on every connect, because the daemon keeps it in memory and
// a restarted one has forgotten. Identifiers and titles only, never a draft or a transcript.
import type { Endpoint } from "./api";

/** How long a burst of changes is gathered before one request says all of it. */
const SETTLE_MS = 300;

interface LaneLike {
  id: string; title: string; agent?: string; interface?: string; session?: string; known?: boolean;
  isolated?: boolean; wt?: string; elsewhere?: boolean; model?: string; effort?: string; follows?: boolean;
}
interface StateLike {
  projects: Record<string, { lanes: string[] } | undefined>;
  lanes: Record<string, LaneLike | undefined>;
}
interface Seams {
  read(): StateLike;
  /** The project's daemon if it is already running: publishing must never be what starts one. */
  endpoint(path: string): Endpoint | undefined;
  post(ep: Endpoint, path: string, body: unknown): Promise<unknown>;
  subscribe(listener: () => void): unknown;
}

/** Whether the window follows this lane's transcript, by its own rule (`store.ts`, `follow`): a
 *  terminal or outside lane with a session its agent has written, Claude's anywhere and another
 *  agent's in a terminal. A phone reads the same transcript, and knows no agent to decide it. */
function follows(l: LaneLike): boolean {
  const agent = l.agent ?? "claude";
  return !!l.session && !!l.known && (l.interface === "terminal" || !!l.elsewhere) && (agent === "claude" || (l.interface === "terminal" && !!l.agent));
}

/** What the daemon is told about one project's lanes, in the order the sidebar draws them. */
export function publishable(state: StateLike, path: string): LaneLike[] {
  const lanes = (state.projects[path]?.lanes ?? []).map((id) => state.lanes[id]);
  return lanes.filter((l): l is LaneLike => !!l).map((l) => ({
    id: l.id, title: l.title, agent: l.agent ?? "claude", interface: l.interface ?? "chat", session: l.session,
    known: !!l.known, isolated: !!l.isolated, wt: l.wt, elsewhere: !!l.elsewhere, model: l.model, effort: l.effort,
    follows: follows(l),
  }));
}

/** Publishes on change; the returned function publishes one project now (on connect). */
export function createLanePublisher({ read, endpoint, post, subscribe }: Seams): (path: string) => void {
  const sent = new Map<string, string>();
  const publish = (path: string, force = false) => {
    const lanes = publishable(read(), path);
    const body = JSON.stringify(lanes);
    if (!force && sent.get(path) === body) return;
    // A daemon that is not there yet says `connected` when it is, and that publishes again.
    const ep = endpoint(path);
    if (!ep) return;
    sent.set(path, body);
    void post(ep, "/api/lanes", lanes).catch(() => sent.delete(path));
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  subscribe(() => {
    timer ??= setTimeout(() => {
      timer = undefined;
      for (const path of Object.keys(read().projects)) publish(path);
    }, SETTLE_MS);
  });
  return (path) => publish(path, true);
}
