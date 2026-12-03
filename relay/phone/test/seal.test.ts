// The page's key exchange and sealing agree with the computer's (`gateway/seal.rs`), which
// wrote `vectors.json` itself.
import { expect, test } from "vitest";
import { fromBase64, text } from "../src/bytes";
import { Broken, offer } from "../src/seal";
import key from "./phone-key.json";
import vectors from "./vectors.json";

async function session(pin = vectors.pin, answer = fromBase64(vectors.answer), rendezvous = vectors.rendezvous) {
  const ecdh = { name: "ECDH", namedCurve: "P-256" };
  const privateKey = await crypto.subtle.importKey("pkcs8", fromBase64(key.private_pkcs8) as BufferSource, ecdh, false, ["deriveBits"]);
  const publicKey = await crypto.subtle.importKey("raw", fromBase64(vectors.hello) as BufferSource, ecdh, true, []);
  const made = await offer({ privateKey, publicKey });
  expect(made.hello).toEqual(fromBase64(vectors.hello));
  return made.finish(rendezvous, pin, answer);
}

test("the computer's answer is accepted and both screens would show one code", async () => {
  expect((await session()).confirm).toBe(vectors.confirm);
});

test("frames the computer sealed open in order, and only in order", async () => {
  const sealed = await session();
  const frames = vectors.sealed.map(fromBase64);
  await expect(sealed.open(frames[1])).rejects.toBeInstanceOf(Broken);
  expect(text(await sealed.open(frames[0]))).toBe(vectors.opened[0]);
  await expect(sealed.open(frames[0])).rejects.toBeInstanceOf(Broken);
  const altered = frames[1].slice();
  altered[0] ^= 1;
  await expect(sealed.open(altered)).rejects.toBeInstanceOf(Broken);
  expect(text(await sealed.open(frames[1]))).toBe(vectors.opened[1]);
  expect(text(await sealed.open(frames[2]))).toBe(vectors.opened[2]);
});

test("frames opened at once still open in the order they arrived", async () => {
  const sealed = await session();
  const opened = await Promise.all(vectors.sealed.map((frame) => sealed.open(fromBase64(frame))));
  expect(opened.map(text)).toEqual(vectors.opened);
});

test("a computer with another key is refused", async () => {
  await expect(session("A".repeat(43))).rejects.toThrow("not the computer");
});

test("an answer for another exchange is refused", async () => {
  await expect(session(vectors.pin, fromBase64(vectors.answer), "another-rendezvous-022")).rejects.toThrow("signature");
  const altered = fromBase64(vectors.answer);
  altered[altered.length - 1] ^= 1;
  await expect(session(vectors.pin, altered)).rejects.toBeInstanceOf(Broken);
  await expect(session(vectors.pin, altered.subarray(1))).rejects.toThrow("size");
});
