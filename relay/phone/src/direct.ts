// The page's way to the computer when the computer itself served the page: plain requests to
// the address it came from. Used on Wi-Fi and Tailscale, where there is no relay in between
// and nothing to seal: Tailscale encrypts the path, and Wi-Fi is said to be unencrypted where
// the person chooses it.
import type { Begun, Status, Transport } from "./connection";
import { Cut, type Answer, type Ask } from "./session";

interface Options {
  /** `fetch`, against the address the page was served from. */
  ask: typeof fetch;
  changed(status: Status): void;
  began?(session: Begun): void;
  now?(): number;
}

const UNREACHABLE = "Can’t reach the computer.";

export class Direct implements Transport {
  status: Status = { kind: "connecting" };
  private started = false;
  private closed = false;
  private open = new Set<AbortController>();

  constructor(private readonly options: Options) {}

  retry() {
    if (this.closed) return;
    // There is no connection to make: the first request says whether the computer is there.
    this.set({ kind: "online" });
    if (this.started) return;
    this.started = true;
    this.options.began?.({ confirm: "" });
  }

  close() {
    this.closed = true;
    for (const request of this.open) request.abort();
  }

  async request(ask: Ask): Promise<Answer> {
    if (this.closed) throw new Cut("closed");
    const control = new AbortController();
    this.open.add(control);
    try {
      const answer = await this.options.ask(ask.path, { method: ask.method, headers: ask.headers, body: ask.body as BodyInit | undefined, signal: control.signal });
      this.set({ kind: "online" });
      return { status: answer.status, headers: [...answer.headers.entries()], body: this.read(answer, control), cancel: () => control.abort() };
    } catch {
      this.open.delete(control);
      throw this.lost();
    }
  }

  private async *read(answer: Response, control: AbortController): AsyncGenerator<Uint8Array> {
    const reader = answer.body?.getReader();
    try {
      for (;;) {
        const chunk = await reader?.read();
        if (!chunk || chunk.done) return;
        yield chunk.value;
      }
    } catch {
      // Cancelled by this page is an ending; anything else is the computer going away.
      if (!control.signal.aborted) throw this.lost();
      throw new Cut("cancelled");
    } finally {
      this.open.delete(control);
    }
  }

  private lost(): Cut {
    if (!this.closed) this.set({ kind: "reconnecting", since: this.status.kind === "reconnecting" ? this.status.since : (this.options.now?.() ?? Date.now()) });
    return new Cut(UNREACHABLE);
  }

  private set(status: Status) {
    if (status.kind === this.status.kind) return;
    this.status = status;
    this.options.changed(status);
  }
}
