// The phone's half of the encryption between it and the computer.
//
// The relay that carries this page's traffic must not be able to read or change it, so every
// session begins with a key exchange the computer signs with the key the pairing link pinned,
// and every frame after it is sealed with AES-256-GCM under a counter. This is the WebCrypto
// twin of `crates/keel/src/gateway/seal.rs` (`Offer`), and `test/vectors.json` — written by
// that file's own tests — is what keeps the two in step.
import { base64url, concat, utf8 } from "./bytes";

/** An uncompressed P-256 point. */
export const POINT = 65;
const SIGNATURE = 64;
const ANSWER = POINT + POINT + SIGNATURE;
const CONTEXT = utf8("keel-relay-v2");
const TO_PHONE = utf8("keel-relay-v2 computer to phone");
const TO_COMPUTER = utf8("keel-relay-v2 phone to computer");
const CONFIRM = utf8("keel-relay-v2 confirm");
const CONFIRM_DIGITS = 6;
const NONCE = 12;
const COUNTER_AT = 4;
const KEY_BITS = 256;
const CURVE = "P-256";
const HASH = "SHA-256";

/** The computer could not be proved to be the one that was paired, or a frame did not open. */
export class Broken extends Error {
  constructor(what: string) {
    super(what);
    this.name = "Broken";
  }
}

const sha256 = async (bytes: Uint8Array) => new Uint8Array(await crypto.subtle.digest(HASH, bytes as BufferSource));

/** One direction's key and how many messages it has sealed or opened. */
class Direction {
  private count = 0n;
  /** Encrypt and decrypt are asynchronous; the counter must follow the wire's order, not theirs. */
  private last: Promise<unknown> = Promise.resolve();
  constructor(private readonly key: CryptoKey, private readonly sealing: boolean) {}

  /** Seal or open the next message, strictly after the one before it. */
  next(message: Uint8Array): Promise<Uint8Array> {
    const run = this.last.then(() => this.one(message));
    this.last = run.catch(() => undefined);
    return run;
  }

  private async one(message: Uint8Array): Promise<Uint8Array> {
    const iv = new Uint8Array(NONCE);
    new DataView(iv.buffer).setBigUint64(COUNTER_AT, this.count);
    const params = { name: "AES-GCM", iv };
    try {
      const done = this.sealing
        ? await crypto.subtle.encrypt(params, this.key, message as BufferSource)
        : await crypto.subtle.decrypt(params, this.key, message as BufferSource);
      this.count += 1n;
      return new Uint8Array(done);
    } catch {
      throw new Broken("a message did not open");
    }
  }
}

/** A session's two halves and the code both screens show. */
export interface Sealed {
  seal(message: Uint8Array): Promise<Uint8Array>;
  /** Fails for a message altered, repeated, skipped or out of order; the session is then over. */
  open(message: Uint8Array): Promise<Uint8Array>;
  /** Six digits from this exchange, the same on the computer only if it ran this one. */
  confirm: string;
}

/** An exchange that has sent its first message and waits for the computer's answer. */
export interface Offer {
  /** The first bytes to send: this side's one-time public key. */
  hello: Uint8Array;
  /** Check the answer against the pinned key and finish, or throw [`Broken`]. */
  finish(rendezvous: string, pin: string, answer: Uint8Array): Promise<Sealed>;
}

/** Begin an exchange. `pair` is a fixed key for the vector test; a real session makes its own. */
export async function offer(pair?: CryptoKeyPair): Promise<Offer> {
  const mine = pair ?? (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: CURVE }, false, ["deriveBits"]));
  const hello = new Uint8Array(await crypto.subtle.exportKey("raw", mine.publicKey));
  return { hello, finish: (rendezvous, pin, answer) => finish(mine.privateKey, hello, rendezvous, pin, answer) };
}

async function finish(mine: CryptoKey, hello: Uint8Array, rendezvous: string, pin: string, answer: Uint8Array): Promise<Sealed> {
  if (answer.length !== ANSWER) throw new Broken("the answer is the wrong size");
  const computer = answer.subarray(0, POINT);
  const identity = answer.subarray(POINT, POINT + POINT);
  const signed = answer.subarray(POINT + POINT);
  if (base64url(await sha256(identity)) !== pin) throw new Broken("this is not the computer that was paired");
  const transcript = concat(CONTEXT, utf8(rendezvous), hello, computer, identity);
  const ecdsa = { name: "ECDSA", namedCurve: CURVE };
  const key = await crypto.subtle.importKey("raw", identity as BufferSource, ecdsa, false, ["verify"]).catch(() => null);
  const proved = key && (await crypto.subtle.verify({ name: "ECDSA", hash: HASH }, key, signed as BufferSource, transcript as BufferSource));
  if (!proved) throw new Broken("the computer's signature does not match");
  const [toComputer, toPhone] = await keys(mine, computer, transcript);
  const sealer = new Direction(toComputer, true);
  const opener = new Direction(toPhone, false);
  return { seal: (m) => sealer.next(m), open: (m) => opener.next(m), confirm: await confirmation(transcript) };
}

/** The two directions' keys from the shared secret, salted with the transcript's hash. */
async function keys(mine: CryptoKey, computer: Uint8Array, transcript: Uint8Array): Promise<[CryptoKey, CryptoKey]> {
  const ecdh = { name: "ECDH", namedCurve: CURVE };
  const theirs = await crypto.subtle.importKey("raw", computer as BufferSource, ecdh, false, []).catch(() => {
    throw new Broken("the computer's key is not a key");
  });
  const shared = await crypto.subtle.deriveBits({ name: "ECDH", public: theirs }, mine, KEY_BITS);
  const base = await crypto.subtle.importKey("raw", shared, "HKDF", false, ["deriveKey"]);
  const salt = await sha256(transcript);
  const derive = (info: Uint8Array, use: KeyUsage) =>
    crypto.subtle.deriveKey({ name: "HKDF", hash: HASH, salt: salt as BufferSource, info: info as BufferSource }, base, { name: "AES-GCM", length: KEY_BITS }, false, [use]);
  return Promise.all([derive(TO_COMPUTER, "encrypt"), derive(TO_PHONE, "decrypt")]);
}

async function confirmation(transcript: Uint8Array): Promise<string> {
  const hash = await sha256(concat(CONFIRM, transcript));
  const code = new DataView(hash.buffer).getUint32(0) % 10 ** CONFIRM_DIGITS;
  return String(code).padStart(CONFIRM_DIGITS, "0");
}
