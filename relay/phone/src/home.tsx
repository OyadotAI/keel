// The second screen: the projects open on the computer and the lanes in each, as inset grouped
// lists under a large title, each row a status tile, the lane's name and what it is doing.
import type { ComponentChildren } from "preact";
import { closedBecause, laneState, readOnly, type LaneInfo, type Project, type State } from "./controller";
import { Icon, Spinner, type IconName } from "./icons";
import { NOT_YET } from "./words";

type LaneState = ReturnType<typeof laneState>;

/** The words for a lane's state: short for the lane's own title bar, longer under a row. */
export const STATE_WORD: Record<LaneState, string> = { needs: "Needs you", working: "Working", idle: "Idle" };
const STATE_LINE: Record<LaneState, string> = { needs: "Waiting for your answer", working: "Working…", idle: "Idle" };
const STATE_ICON: Record<LaneState, IconName> = { needs: "alert", working: "sparkle", idle: "check" };

/** The rounded square that says a lane's state at a glance. */
export function StateTile({ state }: { state: LaneState | "closed" }) {
  if (state === "working") return <span class="tile working"><Spinner size={18} /></span>;
  return <span class={`tile ${state}`}><Icon name={state === "closed" ? "laptop" : STATE_ICON[state]} size={18} /></span>;
}

/** The short tag a lane the phone cannot open carries; `closedBecause` says the whole reason. */
function tag(lane: LaneInfo): string {
  return readOnly(lane) && !(lane.isolated && !lane.wt) ? "Nothing to show yet" : "Not started · send its first message on your computer";
}

/** Under an open lane's title: what it is doing, and on a terminal lane at rest, that it is one. */
function line(lane: LaneInfo, state: LaneState): string {
  if (state !== "idle" || !readOnly(lane)) return STATE_LINE[state];
  return `${lane.interface === "terminal" ? "Terminal" : "Outside Oya Factory"} · idle`;
}

function LaneRow({ project, lane }: { project: Project; lane: LaneInfo }) {
  const state = laneState(project, lane);
  const closed = closedBecause(lane);
  const title = lane.title || "Untitled";
  if (closed)
    return (
      <li class="row closed" aria-disabled="true" aria-label={`${title}: ${closed}`}>
        {state === "needs" ? <StateTile state="needs" /> : <span class="tile closed"><Icon name={lane.interface === "terminal" ? "terminal" : "laptop"} size={18} /></span>}
        <span class="row-text">
          <span class="row-title">{title}</span>
          <span class={`row-sub${state === "needs" ? " needs" : ""}`}>{state === "needs" ? "Waiting for your answer on the computer" : tag(lane)}</span>
        </span>
      </li>
    );
  return (
    <li>
      <a class="row" href={`#lane/${project.id}/${encodeURIComponent(lane.id)}`}>
        <StateTile state={state} />
        <span class="row-text">
          <span class="row-title">{title}</span>
          <span class={`row-sub ${state}`}>{line(lane, state)}</span>
        </span>
        <Icon class="chevron" name="forward" size={16} />
      </a>
    </li>
  );
}

function ProjectGroup({ project }: { project: Project }) {
  // Lanes the phone can open first; the ones that live on the computer after them, quieter.
  const lanes = [...project.lanes.filter((l) => !closedBecause(l)), ...project.lanes.filter((l) => closedBecause(l))];
  return (
    <section class="project">
      <h2>{project.name}</h2>
      {lanes.length === 0 ? (
        <p class="empty dim">No lanes open in this project.</p>
      ) : (
        <ul class="group">{lanes.map((lane) => <LaneRow key={lane.id} project={project} lane={lane} />)}</ul>
      )}
    </section>
  );
}

export function HomeScreen({ state, notice }: { state: State; notice?: ComponentChildren }) {
  const { projects, name } = state;
  return (
    <main class="home">
      <header class="home-head">
        <p class="eyebrow"><Icon name="laptop" size={16} />{name}</p>
        <h1 tabIndex={-1}>Lanes</h1>
        {notice}
      </header>
      <div class="home-body">
        {!projects && <p class="connecting pad" role="status"><Spinner />Reading what’s open on {name}…</p>}
        {projects?.length === 0 && (
          <div class="empty">
            <h2>No projects are open on {name}.</h2>
            <p class="dim">Open one in Oya Factory and it appears here.</p>
          </div>
        )}
        {projects?.map((project) => <ProjectGroup key={project.id} project={project} />)}
        <p class="foot">{NOT_YET}</p>
      </div>
    </main>
  );
}
