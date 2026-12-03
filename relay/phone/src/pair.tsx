// The first screen: pairing this phone with a computer, and every way that can stand.
import { AppTile, Spinner } from "./icons";
import type { Controller, Pair, State } from "./controller";
import { spaced, STOPPED, type Notice } from "./words";

const PAIR: { [K in Pair["kind"]]?: (name: string) => Notice } = {
  none: () => ({ title: "Pair this phone from your computer.", body: "In Oya Factory, choose Pair a phone, then scan the code with this phone’s camera." }),
  bad: () => ({ title: "This link is incomplete.", body: "Scan the code on your computer again." }),
  waiting: (name) => ({ title: "Check your computer.", body: `Confirm on ${name} only if it shows this code. Waiting…` }),
  used: () => ({ title: "This link was already used or has expired.", body: "If your computer shows a different code, choose Not my phone there. Then pair again with a new code." }),
  expired: () => ({ title: "This code was already used or has expired.", body: "On your computer, choose Pair a phone and scan the new code." }),
  timeout: () => ({ title: "Nobody confirmed in time. Nothing was paired.", body: "On your computer, choose Pair a phone and scan the new code." }),
  revoked: (name) => ({ title: `This phone was removed from ${name}.`, body: "To use it again, pair it again from the computer." }),
};

const ENDED = new Set<Pair["kind"]>(["none", "bad", "used", "expired", "timeout", "revoked"]);

/** The six digits, readable aloud one at a time. */
function Code({ code }: { code: string }) {
  return <p class="code-big" aria-label={`Confirmation code ${code.split("").join(" ")}`}>{spaced(code)}</p>;
}

export function PairScreen({ state, app }: { state: State; app: Controller }) {
  const { pair, status, name } = state;
  // A pairing that has ended says its own ending; only one still under way reads the connection's.
  const stopped = status.kind === "stopped" && !ENDED.has(pair.kind);
  const notice = stopped ? STOPPED[status.why](name) : PAIR[pair.kind]?.(name);
  const urgent = pair.kind === "revoked" || (stopped && status.why === "impostor");
  return (
    <main class="pair">
      <AppTile />
      {notice ? (
        <div class="pair-body" role={urgent ? "alert" : "status"}>
          <h1 tabIndex={-1}>{notice.title}</h1>
          {"code" in pair && pair.code && !stopped && <Code code={pair.code} />}
          <p class="dim">{notice.body}</p>
        </div>
      ) : (
        <p class="pair-body connecting" role="status"><Spinner />Connecting to {name}…</p>
      )}
      {stopped && (
        <div class="pair-actions">
          {status.why === "impostor" ? <button class="wide" onClick={app.forget}>Forget this computer</button> : <button class="wide primary" onClick={app.retry}>Try again</button>}
        </div>
      )}
    </main>
  );
}
