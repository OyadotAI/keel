// Keeps one session with the computer alive: dials, redials, and says which of the reasons it
// is when it cannot. Every wait here ends, and every state can be left by `retry`.
import { Broken } from "./seal";
import { Cut, Session, type Answer, type Ask, type Ended, type Socket } from "./session";

/** Why the connection is not being retried on its own, or only slowly. */
export type Why = "offline" | "no-plan" | "signed-out" | "too-many" | "impostor";

export type Status =
  | { kind: "connecting" }
  | { kind: "online" }
  /** Dropped and dialling again; `since` is when it dropped. */
  | { kind: "reconnecting"; since: number }
  | { kind: "stopped"; why: Why };

/** The relay's close codes (`relay/protocol.json`). */
const REFUSED = 4403;
const OFFLINE = 4404;
const REPLACED = 4409;
const TOO_MANY = 4429;
const FIRST_MS = 1000;
const MOST_MS = 30_000;
/** An offline computer is asked after again, slowly: it may only be waking. */
const OFFLINE_MS = 15_000;

/** What the page needs of its way to the computer, whichever way that is. */
export interface Transport {
  status: Status;
  /** Begin, or begin again now whatever was being waited for. */
  retry(): void;
  /** Let go for good. */
  close(): void;
  request(ask: Ask): Promise<Answer>;
}

/** A session that has begun; `confirm` is its six-digit code, empty where there is none. */
export interface Begun {
  confirm: string;
}

interface Options {
  /** Open a socket to this computer's rendezvous on the relay. */
  dial(): Socket;
  r: string;
  k: string;
  changed(status: Status): void;
  /** A session began; its confirmation code is `session.confirm`. */
  began?(session: Session): void;
  now?(): number;
}

export class Connection implements Transport {
  status: Status = { kind: "connecting" };
  private session: Session | undefined;
  private waiters: { resolve(session: Session): void; reject(why: Error): void }[] = [];
  private delay = FIRST_MS;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private closed = false;
  private attempt = 0;
  private dialling: Socket | undefined;

  constructor(private readonly options: Options) {}

  /** Begin, or begin again now whatever was being waited for. */
  retry() {
    if (this.closed || this.status.kind === "online") return;
    clearTimeout(this.timer);
    if (this.status.kind === "stopped") this.set({ kind: "connecting" });
    void this.dial();
  }

  /** Let go for good: the pairing was removed or replaced. */
  close() {
    this.closed = true;
    clearTimeout(this.timer);
    this.session?.close();
    this.fail(new Cut("closed"));
  }

  /** Ask the computer, waiting for a session if one is being made. */
  async request(ask: Ask): Promise<Answer> {
    return (await this.live()).request(ask);
  }

  private live(): Promise<Session> {
    if (this.session) return Promise.resolve(this.session);
    if (this.closed || this.status.kind === "stopped") return Promise.reject(new Cut("not connected"));
    return new Promise((resolve, reject) => this.waiters.push({ resolve, reject }));
  }

  private set(status: Status) {
    this.status = status;
    this.options.changed(status);
  }

  private fail(why: Error) {
    for (const waiter of this.waiters.splice(0)) waiter.reject(why);
  }

  private async dial() {
    const attempt = ++this.attempt;
    let ended: Ended;
    // A dial still waiting on its handshake is let go: each one holds a phone's place on the relay.
    this.dialling?.close();
    const socket = (this.dialling = this.options.dial());
    try {
      const session = await Session.start(socket, this.options.r, this.options.k);
      this.dialling = undefined;
      if (this.closed || attempt !== this.attempt) return session.close();
      this.session = session;
      this.delay = FIRST_MS;
      this.set({ kind: "online" });
      this.options.began?.(session);
      for (const waiter of this.waiters.splice(0)) waiter.resolve(session);
      ended = await session.ended;
      this.session = undefined;
    } catch (why) {
      if (why instanceof Broken) return this.stop("impostor");
      ended = (why as Ended).code === undefined ? { code: 0, reason: String(why) } : (why as Ended);
    }
    if (this.closed || attempt !== this.attempt) return;
    this.after(ended);
  }

  private after(ended: Ended) {
    if (ended.code === REFUSED) return this.stop(ended.reason === "signed-out" ? "signed-out" : "no-plan");
    if (ended.code === TOO_MANY) return this.stop("too-many");
    if (ended.code === OFFLINE) {
      this.stop("offline");
      this.timer = setTimeout(() => this.retry(), OFFLINE_MS);
      return;
    }
    const now = this.options.now?.() ?? Date.now();
    this.set({ kind: "reconnecting", since: this.status.kind === "reconnecting" ? this.status.since : now });
    const wait = ended.code === REPLACED ? 0 : this.delay;
    this.delay = Math.min(this.delay * 2, MOST_MS);
    this.timer = setTimeout(() => void this.dial(), wait);
  }

  private stop(why: Why) {
    this.set({ kind: "stopped", why });
    this.fail(new Cut(why));
  }
}
