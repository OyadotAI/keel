// The relay's own promises: it pairs a computer with its phones, carries their bytes on
// numbered channels, and says why when it will not.
import { SELF } from "cloudflare:test";
import { expect, it } from "vitest";
import protocol from "../protocol.json";

const { closes } = protocol;
const hex = (bytes: Uint8Array) => [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");

/** A computer's secret and the rendezvous id made from it, as the gateway makes them. */
async function identity() {
  const secret = crypto.getRandomValues(new Uint8Array(32));
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", secret));
  const id = btoa(String.fromCharCode(...digest)).replaceAll("+", "-").replaceAll("/", "_").slice(0, protocol.id_length);
  return { secret: hex(secret), id };
}

/** `account` is the key of the Oya account the computer is signed in to; the test's stand-in
 *  for oyabrowser.com (`vitest.config.ts`) answers by what the key is called. */
async function dial(path: string, secret?: string, account = "paid") {
  const headers: Record<string, string> = { Upgrade: "websocket" };
  if (secret) headers.Authorization = `Bearer ${secret}`;
  if (secret && account) headers[protocol.account_header] = account;
  const response = await SELF.fetch(`https://relay.test${path}`, { headers });
  const socket = response.webSocket;
  socket?.accept();
  return { status: response.status, socket };
}

/** The next message or close on a socket. */
function next(socket: WebSocket): Promise<{ data?: string | ArrayBuffer; code?: number; reason?: string }> {
  return new Promise((resolve) => {
    socket.addEventListener("message", (e) => resolve({ data: e.data as string | ArrayBuffer }), { once: true });
    socket.addEventListener("close", (e) => resolve({ code: e.code, reason: e.reason }), { once: true });
  });
}

it("carries bytes between a computer and its phone, on the phone's channel", async () => {
  const { secret, id } = await identity();
  const computer = (await dial(`/c/${id}`, secret)).socket!;
  const opened = next(computer);
  const phone = (await dial(`/d/${id}`)).socket!;
  const { open: channel } = JSON.parse((await opened).data as string) as { open: number };
  expect(channel).toBeTypeOf("number");

  const up = next(computer);
  phone.send(new Uint8Array([1, 2, 3]));
  const framed = new Uint8Array((await up).data as ArrayBuffer);
  expect(new DataView(framed.buffer).getUint32(0)).toBe(channel);
  expect([...framed.slice(4)]).toEqual([1, 2, 3]);

  const down = next(phone);
  const reply = new Uint8Array(4 + 2);
  new DataView(reply.buffer).setUint32(0, channel);
  reply.set([9, 8], 4);
  computer.send(reply);
  expect([...new Uint8Array((await down).data as ArrayBuffer)]).toEqual([9, 8]);

  // The computer finishing with a phone closes that phone; the phone leaving tells the computer.
  const closed = next(phone);
  computer.send(JSON.stringify({ close: channel }));
  expect((await closed).code).toBe(1000);
});

it("tells the computer when a phone leaves", async () => {
  const { secret, id } = await identity();
  const computer = (await dial(`/c/${id}`, secret)).socket!;
  const opened = next(computer);
  const phone = (await dial(`/d/${id}`)).socket!;
  const { open: channel } = JSON.parse((await opened).data as string) as { open: number };
  const left = next(computer);
  phone.close(1000, "bye");
  expect(JSON.parse((await left).data as string)).toEqual({ close: channel });
});

it("answers a heartbeat", async () => {
  const { secret, id } = await identity();
  const computer = (await dial(`/c/${id}`, secret)).socket!;
  const pong = next(computer);
  computer.send(protocol.ping);
  expect((await pong).data).toBe(protocol.pong);
});

it("lets only the computer that made an id connect as it", async () => {
  const { id } = await identity();
  const other = await identity();
  expect((await dial(`/c/${id}`, other.secret)).status).toBe(403);
  expect((await dial(`/c/${id}`)).status).toBe(403);
  expect((await dial(`/c/${id}`, "zz")).status).toBe(403);
});

it("tells a phone its computer is offline, in a close it can read", async () => {
  const { id } = await identity();
  const { socket } = await dial(`/d/${id}`);
  expect(await next(socket!)).toMatchObject({ code: closes.offline, reason: "offline" });
});

it("replaces a computer that connects again, and drops the phones that knew the old one", async () => {
  const { secret, id } = await identity();
  const first = (await dial(`/c/${id}`, secret)).socket!;
  const opened = next(first);
  const phone = (await dial(`/d/${id}`)).socket!;
  await opened;
  const replaced = next(first);
  const dropped = next(phone);
  await dial(`/c/${id}`, secret);
  expect((await replaced).code).toBe(closes.replaced);
  expect((await dropped).code).toBe(closes.replaced);
});

it("routes to the computer that redialled, not the socket it left behind", async () => {
  const { secret, id } = await identity();
  // The first connection never answers its close: a laptop that slept, a network that changed.
  const abandoned = await SELF.fetch(`https://relay.test/c/${id}`, { headers: { Upgrade: "websocket", Authorization: `Bearer ${secret}` } });
  expect(abandoned.status).toBe(101);
  const computer = (await dial(`/c/${id}`, secret)).socket!;
  const opened = next(computer);
  const { status, socket: phone } = await dial(`/d/${id}`);
  expect(status).toBe(101);
  const { open: channel } = JSON.parse((await opened).data as string) as { open: number };
  const up = next(computer);
  phone!.send(new Uint8Array([7]));
  const framed = new Uint8Array((await up).data as ArrayBuffer);
  expect(new DataView(framed.buffer).getUint32(0)).toBe(channel);
});

it("closes a socket that sends more than a message may hold", async () => {
  const { secret, id } = await identity();
  const computer = (await dial(`/c/${id}`, secret)).socket!;
  const opened = next(computer);
  const phone = (await dial(`/d/${id}`)).socket!;
  await opened;
  const closed = next(phone);
  phone.send(new Uint8Array(protocol.max_message + 1));
  expect((await closed).code).toBe(closes.too_big);
});

it("takes no more phones than a computer may have", async () => {
  const { secret, id } = await identity();
  await dial(`/c/${id}`, secret);
  for (let i = 0; i < protocol.max_phones; i++) expect((await dial(`/d/${id}`)).status).toBe(101);
  const { socket } = await dial(`/d/${id}`);
  expect((await next(socket!)).code).toBe(closes.too_many);
});

it("serves nothing else", async () => {
  expect((await SELF.fetch("https://relay.test/")).status).toBe(404);
  expect((await SELF.fetch("https://relay.test/c/short", { headers: { Upgrade: "websocket" } })).status).toBe(404);
  const { id } = await identity();
  expect((await SELF.fetch(`https://relay.test/d/${id}`)).status).toBe(404);
});

// The page seals what it sends before this relay carries it, so what this origin serves as
// that page is the whole of what it could do to read a phone. These headers are that limit.
it("serves the phone page uncached, able to run only its own files and talk only to this relay", async () => {
  const page = await SELF.fetch("https://relay.test/pair");
  expect(page.status).toBe(200);
  expect(page.headers.get("content-type")).toContain("text/html");
  expect(page.headers.get("cache-control")).toBe("no-store");
  expect(page.headers.get("referrer-policy")).toBe("no-referrer");
  const policy = page.headers.get("content-security-policy")!;
  for (const rule of ["default-src 'none'", "script-src 'self'", "style-src 'self'", "connect-src wss://relay.test", "frame-ancestors 'none'"]) expect(policy).toContain(rule);
  expect(policy).not.toContain("unsafe");
  expect(policy).toBe("default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; connect-src wss://relay.test; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; require-trusted-types-for 'script'");
  for (const header of ["strict-transport-security", "cross-origin-opener-policy", "cross-origin-resource-policy", "permissions-policy", "x-frame-options"]) expect(page.headers.get(header), header).toBeTruthy();
  const html = await page.text();
  expect(html).not.toMatch(/<script(?![^>]*\bsrc=)/);
  expect(html).not.toMatch(/https?:\/\//);
  const script = /src="(\/assets\/[^"]+\.js)"/.exec(html)![1];
  const served = await SELF.fetch(`https://relay.test${script}`);
  expect(served.status).toBe(200);
  expect(served.headers.get("cache-control")).toContain("immutable");
  expect(served.headers.get("content-security-policy")).toBe(policy);
  const missing = await SELF.fetch("https://relay.test/assets/nothing.js");
  expect(missing.status).toBe(404);
  expect(missing.headers.get("cache-control")).toBe("no-store");
});

it("refuses a computer by what its account is, in a close it can read", async () => {
  for (const [account, reason] of [["free", "no-plan"], ["revoked", "signed-out"], ["down", "unchecked"], ["", "signed-out"]]) {
    const { secret, id } = await identity();
    const { socket } = await dial(`/c/${id}`, secret, account);
    expect(await next(socket!), account).toMatchObject({ code: closes.refused, reason });
  }
});

it("closes a computer whose plan lapsed when it presents its key again, and keeps one it could not ask about", async () => {
  const lapsing = await identity();
  const { socket } = await dial(`/c/${lapsing.id}`, lapsing.secret, "paid-then-free");
  socket!.send(JSON.stringify({ account: "paid-then-free" }));
  expect(await next(socket!)).toMatchObject({ code: closes.refused, reason: "no-plan" });

  const outage = await identity();
  const kept = await dial(`/c/${outage.id}`, outage.secret, "paid-then-down");
  kept.socket!.send(JSON.stringify({ account: "paid-then-down" }));
  // Still there: a phone can connect and is announced.
  const announced = next(kept.socket!);
  const phone = await dial(`/d/${outage.id}`);
  expect(JSON.parse((await announced).data as string)).toHaveProperty("open");
  phone.socket!.close();
});

it("never passes the account key to a phone", async () => {
  const { secret, id } = await identity();
  const computer = await dial(`/c/${id}`, secret);
  const announced = next(computer.socket!);
  const phone = await dial(`/d/${id}`);
  await announced;
  const heard: unknown[] = [];
  phone.socket!.addEventListener("message", (e) => heard.push(e.data));
  computer.socket!.send(JSON.stringify({ account: "paid" }));
  computer.socket!.send(JSON.stringify({ account: "paid" }));
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(heard).toEqual([]);
});
