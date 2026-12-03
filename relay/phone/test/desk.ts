// A pretend computer that answers requests, for the controller's tests: the gateway and a
// daemon in a few lines, on top of the sealed session `computer.ts` speaks.
import { text } from "../src/bytes";
import { Kind } from "../src/frame";
import type { Socket } from "../src/session";
import { computer, Wire, type Computer } from "./computer";

export interface Asked {
  method: string;
  path: string;
  headers: [string, string][];
  body: unknown;
}

/** What a route answers: a status and a JSON body, or an event stream the test feeds. */
export type Reply = { status?: number; json?: unknown; text?: string } | { events: true };

export interface Desk {
  pin: string;
  rendezvous: string;
  /** Every request the page made, in order. */
  asked: Asked[];
  /** Hand to the controller as its `dial`. */
  dial(): Socket;
  /** Push one event down every open stream whose path starts with `path`. */
  push(path: string, event: string, data: unknown): Promise<void>;
  /** Wait until `check` holds. */
  until(check: () => unknown): Promise<void>;
  /** End the current connection as the relay would. */
  drop(code: number, reason?: string): void;
  /** How many times the page has dialled. */
  dials: number;
}

const TICK_MS = 2;
const PATIENCE = 1500;

/** A desk answering with `route`. One identity across redials, as one computer has. */
export async function desk(route: (asked: Asked) => Reply): Promise<Desk> {
  let wire = new Wire();
  let far: Computer = await computer(wire);
  const identity = far;
  const streams: { path: string; id: number; far: Computer }[] = [];
  const asked: Asked[] = [];
  const self: Desk = {
    pin: far.pin,
    rendezvous: far.rendezvous,
    asked,
    dials: 0,
    dial() {
      self.dials++;
      if (self.dials > 1) wire = new Wire();
      const current = wire;
      void (self.dials > 1 ? computer(current, { as: identity }) : Promise.resolve(far)).then((c) => {
        far = c;
        void serve(c);
        current.phone.onopen?.({});
      });
      return current.phone;
    },
    async push(path, event, data) {
      for (const stream of streams.filter((s) => s.path.startsWith(path) && s.far === far)) {
        await stream.far.send(Kind.Data, stream.id, `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      }
    },
    async until(check) {
      for (let waited = 0; !check(); waited += TICK_MS) {
        if (waited > PATIENCE) throw new Error("the page never got there");
        await new Promise((resolve) => setTimeout(resolve, TICK_MS));
      }
    },
    drop: (code, reason) => wire.drop(code, reason),
  };
  async function serve(c: Computer) {
    const open = new Map<number, { head: Asked; body: string }>();
    for (let at = 0; ; at++) {
      const frame = (await c.got(at + 1))[at];
      if (frame.kind === Kind.Open) open.set(frame.stream, { head: { ...JSON.parse(text(frame.payload)), body: undefined }, body: "" });
      else if (frame.kind === Kind.Data) open.get(frame.stream)!.body += text(frame.payload);
      else if (frame.kind === Kind.End) await answer(c, frame.stream, open.get(frame.stream)!);
    }
  }
  async function answer(c: Computer, id: number, request: { head: Asked; body: string }) {
    const head = { ...request.head, body: request.body ? JSON.parse(request.body) : undefined };
    asked.push(head);
    const reply = route(head);
    if ("events" in reply) {
      streams.push({ path: head.path, id, far: c });
      return c.send(Kind.Head, id, JSON.stringify({ status: 200, headers: [["content-type", "text/event-stream"]] }));
    }
    await c.send(Kind.Head, id, JSON.stringify({ status: reply.status ?? 200, headers: [] }));
    await c.send(Kind.Data, id, reply.text ?? JSON.stringify(reply.json ?? null));
    await c.send(Kind.End, id);
  }
  return self;
}
