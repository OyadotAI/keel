// Frames and event streams: the two small formats everything else is carried in.
import { expect, test } from "vitest";
import { utf8 } from "../src/bytes";
import { credit, decode, encode, Kind, PAYLOAD } from "../src/frame";
import { events } from "../src/sse";

test("a frame survives the wire, and what cannot be one is nothing", () => {
  expect(decode(encode(Kind.Data, 7, utf8("hello")))).toEqual({ kind: Kind.Data, stream: 7, payload: utf8("hello") });
  expect(decode(credit(3, 4096))?.kind).toBe(Kind.Window);
  expect(decode(new Uint8Array(4))).toBeUndefined();
  expect(decode(new Uint8Array([9, 0, 0, 0, 1]))).toBeUndefined();
  expect(decode(new Uint8Array(5 + PAYLOAD + 1).fill(3))).toBeUndefined();
});

async function read(chunks: string[]) {
  async function* body() {
    for (const chunk of chunks) yield utf8(chunk);
  }
  const out = [];
  for await (const event of events(body())) out.push(event);
  return out;
}

test("events are read whole however the bytes were split", async () => {
  const stream = ': keep-alive\n\nevent: record\ndata: {"seq":1}\n\nevent: caught-up\ndata: {"running":\ndata: true}\n\n';
  const whole = await read([stream]);
  expect(whole).toEqual([{ event: "record", data: '{"seq":1}' }, { event: "caught-up", data: '{"running":\ntrue}' }]);
  expect(await read(stream.split(""))).toEqual(whole);
});

test("a character split across two chunks is one character", async () => {
  const bytes = utf8("data: é\n\n");
  async function* body() {
    yield bytes.subarray(0, 7);
    yield bytes.subarray(7);
  }
  const out = [];
  for await (const event of events(body())) out.push(event);
  expect(out).toEqual([{ event: "message", data: "é" }]);
});
