// Push: who may ask, what is sent to Apple and Google (ids only), and which tokens come back dead.
import { SELF } from "cloudflare:test";
import { beforeEach, expect, it } from "vitest";
import protocol from "../protocol.json";
import { deliver, forgetTokens, readNotice, type Notice, type PushEnv } from "../src/push";

const pem = async (key: CryptoKey) => {
  const bytes = new Uint8Array((await crypto.subtle.exportKey("pkcs8", key)) as ArrayBuffer);
  return `-----BEGIN PRIVATE KEY-----\n${btoa(String.fromCharCode(...bytes))}\n-----END PRIVATE KEY-----`;
};

async function keys(): Promise<PushEnv> {
  const ec = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign"])) as CryptoKeyPair;
  const rsa = (await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign"])) as CryptoKeyPair;
  const account = { client_email: "push@oya.iam.gserviceaccount.com", private_key: await pem(rsa.privateKey), project_id: "oya-factory" };
  return { APNS_P8: await pem(ec.privateKey), APNS_KEY_ID: "KEY1234567", APNS_TEAM_ID: "TEAM123456", APNS_TOPIC: "ai.oya.factory.mobile", FCM_SERVICE_ACCOUNT: JSON.stringify(account) };
}

const notice = (to: Notice["to"]): Notice => ({ kind: "card", project: "3f9a1c0be2d44a71aa", lane: "8b2f6c1e-5d0e-4f43-9a0e-2f1f5a8f1c11", to });

/** Apple and Google as they answer a token: `gone` ones are no longer installed. */
function services(gone: string[] = []) {
  const sent: { url: string; body: string; headers: Headers }[] = [];
  const send = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    sent.push({ url, body: String(init?.body ?? ""), headers: new Headers(init?.headers) });
    if (url.includes("oauth2.googleapis.com")) return Response.json({ access_token: "google-access" });
    const token = url.includes("/3/device/") ? url.split("/").at(-1)! : (JSON.parse(String(init?.body)) as { message: { token: string } }).message.token;
    if (gone.includes(token)) return new Response("", { status: url.includes("apple") ? 410 : 404 });
    return new Response("{}");
  }) as typeof fetch;
  return { send, sent };
}

beforeEach(() => forgetTokens());

it("sends each phone the kind and the ids, and nothing that was said", async () => {
  const env = await keys();
  const { send, sent } = services();
  const ios = "ab".repeat(32);
  const dead = await deliver(env, notice([{ platform: "ios", token: ios }, { platform: "android", token: "fcm:token-1" }]), send);
  expect(dead).toEqual([]);
  const apple = sent.find((s) => s.url.includes("push.apple.com"))!;
  expect(apple.url).toBe(`https://api.push.apple.com/3/device/${ios}`);
  expect(apple.headers.get("apns-topic")).toBe("ai.oya.factory.mobile");
  expect(apple.headers.get("authorization")).toMatch(/^bearer [\w-]+\.[\w-]+\.[\w-]+$/);
  expect(JSON.parse(apple.body)).toEqual({ aps: { alert: { title: "Oya Factory", body: "A lane needs you." }, sound: "default", "thread-id": "8b2f6c1e-5d0e-4f43-9a0e-2f1f5a8f1c11" }, kind: "card", project: "3f9a1c0be2d44a71aa", lane: "8b2f6c1e-5d0e-4f43-9a0e-2f1f5a8f1c11" });
  const google = sent.find((s) => s.url.includes("fcm.googleapis.com"))!;
  expect(google.url).toBe("https://fcm.googleapis.com/v1/projects/oya-factory/messages:send");
  expect(JSON.parse(google.body).message.data).toEqual({ kind: "card", project: "3f9a1c0be2d44a71aa", lane: "8b2f6c1e-5d0e-4f43-9a0e-2f1f5a8f1c11" });
  expect(JSON.parse(google.body).message.notification).toBeUndefined();
});

it("names the tokens that no longer reach a phone, so the computer forgets them", async () => {
  const env = await keys();
  const { send } = services(["cd".repeat(32), "fcm:gone"]);
  const dead = await deliver(env, notice([{ platform: "ios", token: "cd".repeat(32) }, { platform: "android", token: "fcm:gone" }, { platform: "android", token: "fcm:here" }]), send);
  expect(dead.sort()).toEqual(["cd".repeat(32), "fcm:gone"].sort());
});

it("uses Apple's sandbox for a development build, and sends nothing a platform has no keys for", async () => {
  const env = await keys();
  const { send, sent } = services();
  await deliver(env, notice([{ platform: "ios", token: "ef".repeat(32), sandbox: true }]), send);
  expect(sent[0].url).toContain("api.sandbox.push.apple.com");
  const bare = services();
  expect(await deliver({}, notice([{ platform: "ios", token: "ab" }, { platform: "android", token: "x" }]), bare.send)).toEqual([]);
  expect(bare.sent).toHaveLength(0);
});

it("reads a notice whole or not at all", () => {
  const good = notice([{ platform: "ios", token: "ab" }]);
  expect(readNotice(good)).toEqual(good);
  for (const bad of [
    { ...good, kind: "prompt" },
    { ...good, lane: "a lane with spaces" },
    { ...good, to: [] },
    { ...good, to: Array.from({ length: protocol.max_phones + 1 }, () => ({ platform: "ios", token: "ab" })) },
    { ...good, to: [{ platform: "web", token: "ab" }] },
    { ...good, to: [{ platform: "ios", token: "a/b" }] },
    null,
  ]) expect(readNotice(bad)).toBeUndefined();
});

it("takes a notice only from the computer that owns the id", async () => {
  const secret = crypto.getRandomValues(new Uint8Array(32));
  const hex = [...secret].map((b) => b.toString(16).padStart(2, "0")).join("");
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", secret));
  const id = btoa(String.fromCharCode(...digest)).replaceAll("+", "-").replaceAll("/", "_").slice(0, protocol.id_length);
  const ask = (auth: string, body: unknown) => SELF.fetch(`https://relay.test/push/${id}`, { method: "POST", headers: { authorization: `Bearer ${auth}`, "content-type": "application/json" }, body: JSON.stringify(body) });
  expect((await ask("00".repeat(32), notice([{ platform: "ios", token: "ab" }]))).status).toBe(403);
  expect((await ask(hex, { kind: "nope" })).status).toBe(400);
  // No keys in the test relay: accepted, and nothing to send.
  const accepted = await ask(hex, notice([{ platform: "ios", token: "ab" }]));
  expect(accepted.status).toBe(200);
  expect(await accepted.json()).toEqual({ dead: [] });
});
