// The second screen: the projects open on the computer and the lanes in each.
import { closedBecause, type LaneInfo, type Project, type State } from "./controller";
import { NOT_YET } from "./words";

function LaneRow({ project, lane, needs }: { project: Project; lane: LaneInfo; needs: boolean }) {
  const closed = closedBecause(lane);
  const state = needs ? "Needs you" : lane.running ? "Working" : "Idle";
  const body = (
    <>
      <span class="row-title">{lane.title || "Untitled"}</span>
      <span class={`row-state${needs ? " needs" : lane.running ? " busy" : ""}`}>{closed ?? state}</span>
    </>
  );
  if (closed) return <li class="row closed" aria-disabled="true">{body}</li>;
  return (
    <li>
      <a class="row" href={`#lane/${project.id}/${encodeURIComponent(lane.id)}`}>{body}<span class="chevron" aria-hidden="true">›</span></a>
    </li>
  );
}

export function HomeScreen({ state }: { state: State }) {
  const { projects, name } = state;
  return (
    <main class="home">
      <header class="bar"><h1 tabIndex={-1}>{name}</h1></header>
      {!projects && <p class="dim pad" role="status">Reading what’s open on {name}…</p>}
      {projects?.length === 0 && (
        <div class="pad">
          <h2>No projects are open on {name}.</h2>
          <p class="dim">Open one in Oya Factory and it appears here.</p>
        </div>
      )}
      {projects?.map((project) => (
        <section key={project.id}>
          <h2 class="section">{project.name}</h2>
          {project.lanes.length === 0 && <p class="dim pad">No lanes open in this project.</p>}
          <ul class="rows">
            {project.lanes.map((lane) => <LaneRow key={lane.id} project={project} lane={lane} needs={project.needs.includes(lane.id)} />)}
          </ul>
        </section>
      ))}
      <p class="foot dim">{NOT_YET}</p>
    </main>
  );
}
