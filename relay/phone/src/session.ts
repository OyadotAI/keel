// One sealed session with the computer: the handshake, then requests as numbered streams.
//
// The phone's side of `crates/keel/src/gateway/session.rs`. A request is OPEN, its body as
// DATA, END; the answer is HEAD, DATA, END. The computer sends only what it has been given
// credit for, so every byte a reader takes is granted back, and a body nobody reads stops the
// stream rather than filling this page's memory.
import { text, utf8 } from "./bytes";
import { Kind, credit, decode, encode, type Frame } from "./frame";
import { offer, type Sealed } from "./seal";

/** The streams a session may have open; the computer refuses the seventeenth. */
export const STREAMS = 16;
/** The most one body frame carries, and at least the 4 KiB the computer asks for. */
const CHUNK = 16 * 1024;
/** The computer's opening credit for a request body; a body past it would need its grants. */
const BODY = 256 * 1024;
/** How often the relay is pinged, and how long its answer may take. */
export const PING_MS = 25_000;
export const PONG_MS = 10_000;
/** The relay's heartbeat words (`relay/protocol.json`), answered without waking the computer. */
const PING = "ping";
const PONG = "pong";
/** How long the computer may take to answer the first message before the socket is let go. */
export const HELLO_MS = 15_000;
/** The most a stream holds unread. The computer may send 256 KiB uncredited; past twice that it is not keeping the rule. */
const UNREAD = 512 * 1024;
const GOING_AWAY = 1000;
const OPEN = 1;

/** The part of a WebSocket this needs, so a test can stand in for one. */
export interface Socket {
  binaryType: string;
  readyState: number;
  send(data: string | ArrayBufferLike | ArrayBufferView): void;
  close(code?: number, reason?: string): void;
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: ((event: { code: number; reason: string }) => void) | null;
  onerror: ((event: unknown) => void) | null;
}

/** Why a session ended: the socket's close code, or 0 with a reason of this page's own. */
export interface Ended {
  code: number;
  reason: string;
}

/** A stream that stopped before its END: what it carried is not a whole answer. */
export class Cut extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = "Cut";
  }
}

export interface Ask {
  method: string;
  path: string;
  headers?: [string, string][];
  body?: Uint8Array;
}

export interface Answer {
  status: number;
  headers: [string, string][];
  /** The body, granted back to the computer as it is read. Read it or `cancel` it. */
  body: AsyncIterable<Uint8Array>;
  /** Stop the stream now: the computer is told, and stops sending. */
  cancel(): void;
}

/** One stream's incoming side. */
class Incoming {
  private chunks: Uint8Array[] = [];
  private done: Error | true | undefined;
  private unread = 0;
  private wake: (() => void) | undefined;
  head: ((answer: { status: number; headers: [string, string][] }) => void) | undefined;
  fail: ((why: Error) => void) | undefined;

  /** Take a chunk; false when more is waiting unread than the computer was ever given credit for. */
  push(chunk: Uint8Array): boolean {
    this.unread += chunk.length;
    if (this.unread > UNREAD) return false;
    this.chunks.push(chunk);
    this.wake?.();
    return true;
  }

  end(why?: Error) {
    this.done ??= why ?? true;
    if (why) this.fail?.(why);
    this.wake?.();
  }

  async *read(granted: (count: number) => void): AsyncGenerator<Uint8Array> {
    for (;;) {
      const chunk = this.chunks.shift();
      if (chunk) {
        this.unread -= chunk.length;
        granted(chunk.length);
        yield chunk;
      } else if (this.done === true) return;
      else if (this.done) throw this.done;
      else await new Promise<void>((resolve) => (this.wake = resolve));
    }
  }
}

export class Session {
  /** Resolves once, when the session is over for any reason. */
  readonly ended: Promise<Ended>;
  private finish!: (ended: Ended) => void;
  private streams = new Map<number, Incoming>();
  private next = 1;
  private over: Ended | undefined;
  private timers: ReturnType<typeof setTimeout>[] = [];

  private constructor(private readonly socket: Socket, private readonly sealed: Sealed) {
    this.ended = new Promise((resolve) => (this.finish = resolve));
  }

  /** The code both screens show for this session. */
  get confirm(): string {
    return this.sealed.confirm;
  }

  /**
   * Connect and prove the computer is the one whose key `pin` names. Rejects with [`Ended`] when
   * the relay closes first, and with `Broken` when the computer is not the one that was paired.
   */
  static start(socket: Socket, rendezvous: string, pin: string): Promise<Session> {
    socket.binaryType = "arraybuffer";
    return new Promise((resolve, reject) => {
      const made = offer();
      // A relay that accepts and then says nothing must not hold the page on "connecting".
      const late = setTimeout(() => {
        socket.onclose = null;
        socket.close(GOING_AWAY);
        reject({ code: 0, reason: "the computer did not answer" } satisfies Ended);
      }, HELLO_MS);
      const settle = <T>(then: (value: T) => void) => (value: T) => (clearTimeout(late), then(value));
      resolve = settle(resolve);
      reject = settle(reject);
      socket.onopen = () => void made.then((o) => socket.send(o.hello), reject);
      socket.onerror = () => undefined;
      socket.onclose = (event) => reject({ code: event.code, reason: event.reason } satisfies Ended);
      socket.onmessage = (event) => {
        if (typeof event.data === "string") return;
        socket.onmessage = null;
        const answer = new Uint8Array(event.data as ArrayBuffer);
        made.then((o) => o.finish(rendezvous, pin, answer)).then((sealed) => {
          const session = new Session(socket, sealed);
          session.listen();
          resolve(session);
        }, (why) => {
          socket.onclose = null;
          socket.close(GOING_AWAY);
          reject(why);
        });
      };
    });
  }

  private listen() {
    // Opened strictly in arrival order: the counter is the wire's, whatever decrypt's timing.
    let last: Promise<unknown> = Promise.resolve();
    this.socket.onmessage = (event) => {
      if (typeof event.data === "string") return this.pong(event.data);
      const sealed = new Uint8Array(event.data as ArrayBuffer);
      last = last.then(() => this.sealed.open(sealed)).then((opened) => this.take(decode(opened)), () => this.close("a message did not open"));
    };
    this.socket.onclose = (event) => this.stop({ code: event.code, reason: event.reason });
    this.beat();
  }

  private beat() {
    this.timers.push(setTimeout(() => {
      if (this.over) return;
      this.socket.send(PING);
      this.timers = [setTimeout(() => this.close("the relay stopped answering"), PONG_MS)];
    }, PING_MS));
  }

  private pong(word: string) {
    if (word !== PONG) return;
    this.timers.forEach(clearTimeout);
    this.timers = [];
    this.beat();
  }

  private take(frame: Frame | undefined) {
    if (!frame) return this.close("a frame was not a frame");
    const stream = this.streams.get(frame.stream);
    if (!stream) return;
    if (frame.kind === Kind.Head) {
      try {
        stream.head?.(JSON.parse(text(frame.payload)) as { status: number; headers: [string, string][] });
      } catch {
        this.drop(frame.stream, new Cut("the answer's beginning could not be read"));
      }
    } else if (frame.kind === Kind.Data) {
      if (stream.push(frame.payload)) return;
      this.send(encode(Kind.Reset, frame.stream, utf8("too much unread")));
      this.drop(frame.stream, new Cut("the computer sent more than was asked for"));
    }
    else if (frame.kind === Kind.End) this.drop(frame.stream);
    else if (frame.kind === Kind.Reset) this.drop(frame.stream, new Cut(text(frame.payload) || "the computer ended it"));
  }

  private drop(id: number, why?: Error) {
    this.streams.get(id)?.end(why);
    this.streams.delete(id);
  }

  private send(frame: Uint8Array) {
    if (this.over) return;
    void this.sealed.seal(frame).then((sealed) => {
      if (!this.over && this.socket.readyState === OPEN) this.socket.send(sealed);
    }, () => this.close("a message could not be sealed"));
  }

  /** Ask the computer for something. The promise settles when the answer begins. */
  request(ask: Ask): Promise<Answer> {
    if (this.over) return Promise.reject(new Cut(this.over.reason));
    if (this.streams.size >= STREAMS) return Promise.reject(new Cut("too many requests at once"));
    if ((ask.body?.length ?? 0) > BODY) return Promise.reject(new Cut("that is too much to send from a phone"));
    const id = this.next++;
    const incoming = new Incoming();
    this.streams.set(id, incoming);
    const open = { method: ask.method, path: ask.path, headers: ask.headers ?? [], ws: false };
    this.send(encode(Kind.Open, id, utf8(JSON.stringify(open))));
    for (let at = 0; at < (ask.body?.length ?? 0); at += CHUNK) this.send(encode(Kind.Data, id, ask.body!.subarray(at, at + CHUNK)));
    this.send(encode(Kind.End, id));
    const cancel = () => {
      if (!this.streams.has(id)) return;
      this.send(encode(Kind.Reset, id, utf8("cancelled")));
      this.drop(id, new Cut("cancelled"));
    };
    return new Promise((resolve, reject) => {
      incoming.fail = reject;
      incoming.head = (head) => resolve({ ...head, body: incoming.read((count) => void (this.streams.has(id) && this.send(credit(id, count)))), cancel });
    });
  }

  /** End the session from this side. */
  close(reason = "closed") {
    if (this.over) return;
    try {
      this.socket.close(GOING_AWAY);
    } catch {
      // Already closed.
    }
    this.stop({ code: 0, reason });
  }

  private stop(ended: Ended) {
    if (this.over) return;
    this.over = ended;
    // Nothing more is opened: a session that failed once is not read from again.
    this.socket.onmessage = null;
    this.timers.forEach(clearTimeout);
    for (const id of [...this.streams.keys()]) this.drop(id, new Cut(ended.reason || "the connection dropped"));
    this.finish(ended);
  }
}
