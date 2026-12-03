// A stand-in for the computer's half of a session, for tests: it answers the handshake with
// a key of its own and speaks sealed frames back. `crates/keel/src/gateway/seal.rs` is the
// real one; `vectors.json` is what proves this page agrees with it.
import { base64url, concat, utf8 } from "../src/bytes";
import { decode, encode, Kind, type Frame } from "../src/frame";
import type { Socket } from "../src/session";

const subtle = crypto.subtle;
const raw = async (key: CryptoKey) => new Uint8Array(await subtle.exportKey("raw", key));
const sha = async (bytes: Uint8Array) => new Uint8Array(await subtle.digest("SHA-256", bytes as BufferSource));

/** The two ends of a pretend WebSocket: `phone` is handed to the session, the rest drives it. */
export class Wire {
  sent: (string | Uint8Array)[] = [];
  closed: number | undefined;
  onSend: ((data: string | Uint8Array) => void) | undefined;
  phone: Socket = {
    binaryType: "blob",
    readyState: 1,
    send: (data) => {
      const item = typeof data === "string" ? data : new Uint8Array(data as ArrayBuffer).slice();
      this.sent.push(item);
      this.onSend?.(item);
    },
    close: (code) => {
      this.closed = code;
      this.phone.readyState = 3;
    },
    onopen: null,
    onmessage: null,
    onclose: null,
    onerror: null,
  };
  deliver(data: string | Uint8Array) {
    this.phone.onmessage?.({ data: typeof data === "string" ? data : data.slice().buffer });
  }
  drop(code: number, reason = "") {
    this.phone.readyState = 3;
    this.phone.onclose?.({ code, reason });
  }
}

export interface Computer {
  pin: string;
  rendezvous: string;
  /** The long-term key, so a redial can be answered by the same computer. */
  identity: CryptoKeyPair;
  /** Frames the phone sent, opened, in order. */
  frames: Frame[];
  send(kind: Kind, stream: number, payload?: Uint8Array | string): Promise<void>;
  /** Wait until the phone has sent `count` frames. */
  got(count: number): Promise<Frame[]>;
}

/** Answer the handshake on `wire` and return the computer's side of the session. */
export async function computer(wire: Wire, options: { wrongKey?: boolean; as?: Computer } = {}): Promise<Computer> {
  const rendezvous = "test-rendezvous-id-022";
  const identity = options.as?.identity ?? (await subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]));
  const other = await subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const pin = base64url(await sha(await raw((options.wrongKey ? other : identity).publicKey)));
  const frames: Frame[] = [];
  let waiting: (() => void) | undefined;
  let keys: { seal: CryptoKey; open: CryptoKey } | undefined;
  let sealed = 0n;
  let opened = 0n;
  let chain: Promise<unknown> = Promise.resolve();
  const nonce = (count: bigint) => {
    const iv = new Uint8Array(12);
    new DataView(iv.buffer).setBigUint64(4, count);
    return iv;
  };
  wire.onSend = (data) => {
    if (typeof data === "string") return;
    chain = chain.then(async () => {
      if (!keys) return void (keys = await answer(data));
      const plain = await subtle.decrypt({ name: "AES-GCM", iv: nonce(opened++) }, keys.open, data as BufferSource);
      frames.push(decode(new Uint8Array(plain))!);
      waiting?.();
    });
  };
  async function answer(hello: Uint8Array) {
    const mine = await subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
    const ours = await raw(mine.publicKey);
    const longTerm = await raw(identity.publicKey);
    const transcript = concat(utf8("keel-relay-v2"), utf8(rendezvous), hello, ours, longTerm);
    const signed = new Uint8Array(await subtle.sign({ name: "ECDSA", hash: "SHA-256" }, identity.privateKey, transcript as BufferSource));
    const theirs = await subtle.importKey("raw", hello as BufferSource, { name: "ECDH", namedCurve: "P-256" }, false, []);
    const base = await subtle.importKey("raw", await subtle.deriveBits({ name: "ECDH", public: theirs }, mine.privateKey, 256), "HKDF", false, ["deriveKey"]);
    const salt = await sha(transcript);
    const derive = (info: string, use: KeyUsage) =>
      subtle.deriveKey({ name: "HKDF", hash: "SHA-256", salt: salt as BufferSource, info: utf8(info) as BufferSource }, base, { name: "AES-GCM", length: 256 }, false, [use]);
    const made = { seal: await derive("keel-relay-v2 computer to phone", "encrypt"), open: await derive("keel-relay-v2 phone to computer", "decrypt") };
    wire.deliver(concat(ours, longTerm, signed));
    return made;
  }
  return {
    pin,
    rendezvous,
    identity,
    frames,
    async send(kind, stream, payload = new Uint8Array()) {
      const body = typeof payload === "string" ? utf8(payload) : payload;
      const out = await subtle.encrypt({ name: "AES-GCM", iv: nonce(sealed++) }, keys!.seal, encode(kind, stream, body) as BufferSource);
      wire.deliver(new Uint8Array(out));
    },
    async got(count) {
      while (frames.length < count) await new Promise<void>((resolve) => (waiting = resolve));
      return frames;
    },
  };
}
