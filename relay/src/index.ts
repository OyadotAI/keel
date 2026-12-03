// The Oya Factory relay: how a phone on any network reaches a computer that accepts no
// connections. Both dial out to here, and this carries bytes between them.
//
// It carries and nothing else. What passes is sealed between the phone and the computer
// (`crates/keel/src/gateway/seal.rs`), so this sees who is connected to whom, when, and how
// much — never a token, a prompt or a path. One Durable Object per computer holds its socket
// and its phones' sockets, hibernating between messages so an idle computer costs nothing.
import { DurableObject } from "cloudflare:workers";
import protocol from "../protocol.json";
import { ACCOUNT_HEADER, entitled, type Env } from "./plan";
import { deliver, readNotice } from "./push";

const { closes } = protocol;
const ID = new RegExp(`^[A-Za-z0-9_-]{${protocol.id_length}}$`);
const CHANNEL_BYTES = 4;
const NORMAL = 1000;
const TOO_MANY_REQUESTS = 429;
const ASSETS = "/assets/";
const YEAR_SECONDS = 31_536_000;
/** What every answer for the phone page carries besides its content policy. */
const HARDENING = {
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "strict-transport-security": `max-age=${YEAR_SECONDS}; includeSubDomains`,
  "cross-origin-opener-policy": "same-origin",
  "cross-origin-resource-policy": "same-origin",
  "permissions-policy": "camera=(), microphone=(), geolocation=(), payment=(), usb=()",
};

/**
 * The phone page (`relay/phone`, built into `public/`) and its files.
 *
 * The page seals everything before this relay carries it, so the one way this origin could
 * read a phone's traffic is by serving it different script. The policy below is what narrows
 * that to "the files in this deploy": no inline script, no other origin for script, style or
 * connections, and no framing. The pairing link's secret is in its fragment, which never
 * reaches a server, and the page is never cached.
 */
async function page(request: Request, env: Env, url: URL): Promise<Response> {
  const served = await env.ASSETS.fetch(request);
  const response = new Response(served.body, served);
  const sockets = `${url.protocol === "https:" ? "wss" : "ws"}://${url.host}`;
  const policy = `default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; connect-src ${sockets}; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; require-trusted-types-for 'script'`;
  for (const [name, value] of Object.entries({ ...HARDENING, "content-security-policy": policy })) response.headers.set(name, value);
  const hashed = url.pathname.startsWith(ASSETS) && served.ok;
  response.headers.set("cache-control", hashed ? `public, max-age=${YEAR_SECONDS}, immutable` : "no-store");
  return response;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/pair" || url.pathname.startsWith(ASSETS)) return page(request, env, url);
    const [, side, id, ...more] = url.pathname.split("/");
    const socket = request.headers.get("Upgrade")?.toLowerCase() === "websocket";
    if (side === "push" && request.method === "POST" && ID.test(id ?? "") && more.length === 0) return push(request, env, id);
    if (side === "c" && env.DIALS) {
      const from = request.headers.get("cf-connecting-ip") ?? "unknown";
      if (!(await env.DIALS.limit({ key: from })).success) return new Response("Too many connections. Try again in a minute.", { status: TOO_MANY_REQUESTS });
    }
    if ((side === "c" || side === "d") && ID.test(id ?? "") && more.length === 0 && socket) {
      return env.COMPUTER.get(env.COMPUTER.idFromName(id)).fetch(request);
    }
    return new Response("Not found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;

/**
 * `POST /push/<r>`: a computer asks for its phones to be told something. Only the computer that
 * owns `r` (the secret it dials with), a bounded number of times, and stateless: the phones'
 * tokens arrive with each notice and are kept nowhere.
 */
async function push(request: Request, env: Env, id: string): Promise<Response> {
  const secret = request.headers.get("Authorization")?.replace(/^Bearer /, "") ?? "";
  if (!(await owns(secret, id))) return new Response("Not this computer's id.", { status: 403 });
  // Limited by the address it came from as well as the id: an id costs nothing to make, so a
  // limit on it alone would let one sender spread its notices over as many ids as it liked.
  const from = request.headers.get("cf-connecting-ip") ?? "unknown";
  for (const key of [id, `ip:${from}`]) {
    if (env.PUSHES && !(await env.PUSHES.limit({ key })).success) return new Response("Too many notices.", { status: 429 });
  }
  const notice = readNotice(await request.json().catch(() => undefined));
  if (!notice) return new Response("Not a notice.", { status: 400 });
  return Response.json({ dead: await deliver(env, notice) });
}

/**
 * What a socket is: the computer, or a phone on a numbered channel. A computer's `until` is how
 * long its last plan check is good for, in milliseconds since the epoch: it must present its
 * account key again before then (`{"account": key}`), because the key itself is kept nowhere.
 */
type Who = { computer: true; until: number; asked: number } | { channel: number };

const MS = 1000;
/** A computer's record after a plan check that passed just now. */
const checked = (): Who => ({ computer: true, until: Date.now() + protocol.good_for_seconds * MS, asked: Date.now() });

const base64url = (bytes: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(bytes))).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");

/** Whether `secret` (hex) is the one this rendezvous id was made from: only its computer has it. */
async function owns(secret: string, id: string): Promise<boolean> {
  if (!/^([0-9a-f]{2}){16,64}$/.test(secret)) return false;
  const bytes = Uint8Array.from(secret.match(/../g)!, (pair) => parseInt(pair, 16));
  return base64url(await crypto.subtle.digest("SHA-256", bytes)).slice(0, protocol.id_length) === id;
}

/** One computer and the phones connected to it. */
export class Computer extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // Heartbeats are answered without waking this object.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair(protocol.ping, protocol.pong));
  }

  async fetch(request: Request): Promise<Response> {
    const [, side, id] = new URL(request.url).pathname.split("/");
    const { 0: client, 1: server } = new WebSocketPair();
    const refuse = (code: number, reason: string) => {
      // Accepted and then closed, so the other side can read why: a failed upgrade tells a
      // browser nothing at all.
      server.accept();
      server.close(code, reason);
      return new Response(null, { status: 101, webSocket: client });
    };
    if (side === "c") {
      const secret = request.headers.get("Authorization")?.replace(/^Bearer /, "") ?? "";
      if (!(await owns(secret, id))) return new Response("Not this computer's id.", { status: 403 });
      const plan = await entitled(request.headers.get(ACCOUNT_HEADER), this.env);
      if (!plan.ok) return refuse(closes.refused, plan.reason);
      // A computer that reconnects replaces itself; its old phones were talking to the old one.
      for (const old of this.ctx.getWebSockets()) old.close(closes.replaced, "replaced");
      this.ctx.acceptWebSocket(server, ["computer"]);
      server.serializeAttachment(checked());
      return new Response(null, { status: 101, webSocket: client });
    }
    const computer = this.current();
    if (!computer) return refuse(closes.offline, "offline");
    const phones = this.phones();
    if (phones.length >= protocol.max_phones) return refuse(closes.too_many, "too many phones");
    const channel = this.freeChannel(phones);
    this.ctx.acceptWebSocket(server, ["phone", `channel:${channel}`]);
    server.serializeAttachment({ channel } satisfies Who);
    computer.send(JSON.stringify({ open: channel }));
    return new Response(null, { status: 101, webSocket: client });
  }

  /** The computer's socket, if it is really there. */
  private computer(): WebSocket | undefined {
    // Open, not merely listed: a socket closed from this side stays in the list until its
    // peer answers the close, and a computer that redialled after sleep or a network change
    // never answers for its old one. Taking the first listed sent every phone to a dead socket.
    return this.ctx.getWebSockets("computer").find((socket) => socket.readyState === WebSocket.OPEN);
  }

  /**
   * The computer's socket, if its plan check is still good. One whose check ran out without
   * being renewed is closed: a build that skips presenting its key gets an hour, not forever.
   */
  private current(): WebSocket | undefined {
    const computer = this.computer();
    if (computer && (computer.deserializeAttachment() as { until: number }).until < Date.now()) {
      computer.close(closes.refused, "unchecked");
      return undefined;
    }
    return computer;
  }

  /** The computer presented its account key again: check the plan, and say so if it lapsed. */
  private async renew(computer: WebSocket, key: string) {
    // Each presentation is a request to the account's server, so one socket may cause only so
    // many: a computer keeps to fifteen minutes, and anything faster is not asking in good faith.
    const who = computer.deserializeAttachment() as { until: number; asked: number };
    const gap = Number(this.env.RENEW_AT_MOST_EVERY_SECONDS ?? protocol.renew_at_most_every_seconds);
    if (Date.now() - who.asked < gap * MS) return;
    computer.serializeAttachment({ ...who, computer: true, asked: Date.now() } satisfies Who);
    const plan = await entitled(key, this.env);
    if (plan.ok) return computer.serializeAttachment(checked());
    // Could not be asked: the last good answer stands until it runs out.
    if (plan.reason !== "unchecked") computer.close(closes.refused, plan.reason);
  }

  /** The phones that are really there, for the same reason. */
  private phones(): WebSocket[] {
    return this.ctx.getWebSockets("phone").filter((socket) => socket.readyState === WebSocket.OPEN);
  }

  /** A channel number no connected phone has. Random, so nothing needs storing across hibernation. */
  private freeChannel(phones: WebSocket[]): number {
    const taken = new Set(phones.map((p) => (p.deserializeAttachment() as { channel: number }).channel));
    for (;;) {
      const channel = crypto.getRandomValues(new Uint32Array(1))[0];
      if (!taken.has(channel)) return channel;
    }
  }

  async webSocketMessage(socket: WebSocket, message: string | ArrayBuffer) {
    const size = typeof message === "string" ? message.length : message.byteLength;
    if (size > protocol.max_message) return socket.close(closes.too_big, "too big");
    const who = socket.deserializeAttachment() as Who;
    if ("computer" in who) return this.fromComputer(socket, message);
    const computer = this.current();
    if (!computer) return socket.close(closes.offline, "offline");
    // Phones send sealed bytes and nothing else; text from one is not part of the protocol.
    if (typeof message === "string") return socket.close(closes.too_big, "bytes only");
    const framed = new Uint8Array(CHANNEL_BYTES + message.byteLength);
    new DataView(framed.buffer).setUint32(0, who.channel);
    framed.set(new Uint8Array(message), CHANNEL_BYTES);
    computer.send(framed);
  }

  /** From the computer: bytes for one phone, or word that it has finished with one. */
  private async fromComputer(computer: WebSocket, message: string | ArrayBuffer) {
    if (typeof message === "string") {
      let said: { close?: unknown; account?: unknown };
      try { said = JSON.parse(message) as typeof said; } catch { return; }
      // Never forwarded: text from the computer is for this relay alone.
      if (typeof said.account === "string") return this.renew(computer, said.account);
      const closed = said.close;
      if (typeof closed === "number") for (const phone of this.ctx.getWebSockets(`channel:${closed}`)) phone.close(NORMAL, "closed");
      return;
    }
    if (message.byteLength < CHANNEL_BYTES) return;
    const channel = new DataView(message).getUint32(0);
    for (const phone of this.ctx.getWebSockets(`channel:${channel}`)) phone.send(message.slice(CHANNEL_BYTES));
  }

  async webSocketClose(socket: WebSocket, code: number, reason: string) {
    const who = socket.deserializeAttachment() as Who;
    try { socket.close(code, reason); } catch { /* already closed */ }
    if ("computer" in who) {
      // Only when no newer computer socket took its place.
      if (!this.computer()) for (const phone of this.phones()) phone.close(closes.offline, "offline");
      return;
    }
    this.computer()?.send(JSON.stringify({ close: who.channel }));
  }

  async webSocketError(socket: WebSocket) {
    await this.webSocketClose(socket, closes.offline, "error");
  }
}
