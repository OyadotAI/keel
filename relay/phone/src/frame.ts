// The frames inside a sealed session: many requests and streams over one connection.
// One byte of kind, the stream's number, a payload. Mirrors `crates/keel/src/gateway/frame.rs`.
import { concat } from "./bytes";

/** What a frame is; the numbers are the wire's. */
export const Kind = { Open: 1, Head: 2, Data: 3, Text: 4, End: 5, Reset: 6, Window: 7 } as const;
export type Kind = (typeof Kind)[keyof typeof Kind];

/** The most a frame's payload carries. */
export const PAYLOAD = 32 * 1024;
const HEADER = 5;
const STREAM_AT = 1;
const U32 = 4;

export interface Frame {
  kind: Kind;
  stream: number;
  payload: Uint8Array;
}

const KINDS = new Set<number>(Object.values(Kind));

/** A frame's bytes, before sealing. */
export function encode(kind: Kind, stream: number, payload: Uint8Array = new Uint8Array()): Uint8Array {
  const header = new Uint8Array(HEADER);
  header[0] = kind;
  new DataView(header.buffer).setUint32(STREAM_AT, stream);
  return concat(header, payload);
}

/** A frame from opened bytes; nothing for what cannot be one, and the session ends there. */
export function decode(bytes: Uint8Array): Frame | undefined {
  if (bytes.length < HEADER || bytes.length - HEADER > PAYLOAD || !KINDS.has(bytes[0])) return undefined;
  const stream = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(STREAM_AT);
  return { kind: bytes[0] as Kind, stream, payload: bytes.subarray(HEADER) };
}

/** A `Window` frame granting `count` more bytes on `stream`. */
export function credit(stream: number, count: number): Uint8Array {
  const payload = new Uint8Array(U32);
  new DataView(payload.buffer).setUint32(0, count);
  return encode(Kind.Window, stream, payload);
}
