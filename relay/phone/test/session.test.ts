// Requests as streams over a sealed session: order, credit, endings and the heartbeat.
import { afterEach, expect, test, vi } from "vitest";
import { text, utf8 } from "../src/bytes";
import { Kind } from "../src/frame";
import { Cut, HELLO_MS, PING_MS, PONG_MS, Session, STREAMS } from "../src/session";
import { computer, Wire } from "./computer";

afterEach(() => vi.useRealTimers());

async function started() {
  const wire = new Wire();
  const far = await computer(wire);
  const starting = Session.start(wire.phone, far.rendezvous, far.pin);
  wire.phone.onopen?.({});
  return { wire, far, session: await starting };
}

async function all(body: AsyncIterable<Uint8Array>): Promise<string> {
  let out = "";
  for await (const chunk of body) out += text(chunk);
  return out;
}

test("a request is open, body, end; its answer is read to the end and granted back", async () => {
  const { far, session } = await started();
  const asking = session.request({ method: "POST", path: "/api/x", headers: [["authorization", "Bearer t"]], body: utf8("{}") });
  const [open, data, end] = await far.got(3);
  expect(JSON.parse(text(open.payload))).toEqual({ method: "POST", path: "/api/x", headers: [["authorization", "Bearer t"]], ws: false });
  expect([open.kind, data.kind, end.kind]).toEqual([Kind.Open, Kind.Data, Kind.End]);
  await far.send(Kind.Head, open.stream, JSON.stringify({ status: 200, headers: [["content-type", "text/plain"]] }));
  await far.send(Kind.Data, open.stream, "hel");
  await far.send(Kind.Data, open.stream, "lo");
  await far.send(Kind.End, open.stream);
  const answer = await asking;
  expect(answer.status).toBe(200);
  expect(await all(answer.body)).toBe("hello");
  const granted = (await far.got(5)).slice(3);
  expect(granted.map((f) => [f.kind, new DataView(f.payload.buffer, f.payload.byteOffset).getUint32(0)])).toEqual([[Kind.Window, 3], [Kind.Window, 2]]);
});

test("requests made at once reach the computer in the order they were made", async () => {
  const { far, session } = await started();
  for (let i = 0; i < 5; i++) void session.request({ method: "GET", path: `/${i}` }).catch(() => undefined);
  const opens = (await far.got(10)).filter((f) => f.kind === Kind.Open);
  expect(opens.map((f) => JSON.parse(text(f.payload)).path)).toEqual(["/0", "/1", "/2", "/3", "/4"]);
});

test("an answer that stops without its end is an error, not a short answer", async () => {
  const { far, session } = await started();
  const asking = session.request({ method: "GET", path: "/a" });
  const [open] = await far.got(2);
  await far.send(Kind.Head, open.stream, JSON.stringify({ status: 200, headers: [] }));
  await far.send(Kind.Data, open.stream, "half");
  await far.send(Kind.Reset, open.stream, "the project closed");
  const answer = await asking;
  await expect(all(answer.body)).rejects.toThrow("the project closed");
});

test("a dropped connection ends every request and says why", async () => {
  const { wire, far, session } = await started();
  const unanswered = session.request({ method: "GET", path: "/a" });
  const reading = session.request({ method: "GET", path: "/b" });
  const frames = await far.got(4);
  await far.send(Kind.Head, frames[2].stream, JSON.stringify({ status: 200, headers: [] }));
  const answer = await reading;
  wire.drop(4404, "offline");
  await expect(unanswered).rejects.toBeInstanceOf(Cut);
  await expect(all(answer.body)).rejects.toBeInstanceOf(Cut);
  expect(await session.ended).toEqual({ code: 4404, reason: "offline" });
  await expect(session.request({ method: "GET", path: "/c" })).rejects.toBeInstanceOf(Cut);
});

test("cancelling tells the computer and frees the stream", async () => {
  const { far, session } = await started();
  const asking = session.request({ method: "GET", path: "/events" });
  const [open] = await far.got(2);
  await far.send(Kind.Head, open.stream, JSON.stringify({ status: 200, headers: [] }));
  (await asking).cancel();
  expect((await far.got(3))[2].kind).toBe(Kind.Reset);
});

test("no more streams than the computer allows are opened", async () => {
  const { session } = await started();
  for (let i = 0; i < STREAMS; i++) void session.request({ method: "GET", path: "/s" }).catch(() => undefined);
  await expect(session.request({ method: "GET", path: "/one-more" })).rejects.toThrow("too many");
});

test("a message that does not open ends the session", async () => {
  const { wire, session } = await started();
  wire.deliver(new Uint8Array(40));
  expect((await session.ended).reason).toContain("did not open");
  expect(wire.closed).toBeDefined();
});

test("a computer whose key was not the one paired is refused before anything is sent", async () => {
  const wire = new Wire();
  const far = await computer(wire, { wrongKey: true });
  const starting = Session.start(wire.phone, far.rendezvous, far.pin);
  wire.phone.onopen?.({});
  await expect(starting).rejects.toThrow("not the computer");
  expect(wire.sent.length).toBe(1);
});

test("a relay that closes before the handshake gives its code", async () => {
  const wire = new Wire();
  const starting = Session.start(wire.phone, "r", "k");
  wire.drop(4403, "no-plan");
  await expect(starting).rejects.toEqual({ code: 4403, reason: "no-plan" });
});

test("the relay is pinged, and one that stops answering is let go", async () => {
  const { wire, session } = await started();
  vi.useFakeTimers();
  // Timers armed before the fake clock are real; start a fresh beat under it.
  wire.deliver("pong");
  vi.advanceTimersByTime(PING_MS);
  expect(wire.sent.at(-1)).toBe("ping");
  wire.deliver("pong");
  vi.advanceTimersByTime(PING_MS);
  vi.advanceTimersByTime(PONG_MS);
  expect((await session.ended).reason).toContain("stopped answering");
});

test("a relay that accepts and then says nothing is let go", async () => {
  vi.useFakeTimers();
  const wire = new Wire();
  const starting = Session.start(wire.phone, "r", "k");
  const refused = expect(starting).rejects.toMatchObject({ reason: "the computer did not answer" });
  await vi.advanceTimersByTimeAsync(HELLO_MS);
  await refused;
  expect(wire.closed).toBeDefined();
});

test("a computer that sends far more than was read has that stream ended, not this page's memory", async () => {
  const { far, session } = await started();
  const asking = session.request({ method: "GET", path: "/big" });
  const [open] = await far.got(2);
  await far.send(Kind.Head, open.stream, JSON.stringify({ status: 200, headers: [] }));
  const answer = await asking;
  for (let i = 0; i < 20; i++) await far.send(Kind.Data, open.stream, new Uint8Array(32 * 1024));
  expect((await far.got(3))[2].kind).toBe(Kind.Reset);
  await expect(all(answer.body)).rejects.toThrow("more than was asked for");
});
