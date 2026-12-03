// Sending a phone a notification: the relay's half of push.
//
// A computer asks (`POST /push/<r>`, with the same secret it dials with) when a card is waiting or
// a chat turn ended, naming the phones to tell by their push tokens. The relay holds Apple's and
// Google's keys, so it is the one that can send; it stores nothing, and what it sends is ids only:
// the kind, the project's id and the lane's. The app turns those into words with the names it
// last listed, so a project's or a lane's name never leaves the computer.
import protocol from "../protocol.json";

export interface PushEnv {
  /** Apple: the `.p8` key's text, its key id, and the team it belongs to. */
  APNS_P8?: string;
  APNS_KEY_ID?: string;
  APNS_TEAM_ID?: string;
  /** The app's bundle id: `ai.oya.factory.mobile`. */
  APNS_TOPIC?: string;
  /** Google: the Firebase service account's JSON. */
  FCM_SERVICE_ACCOUNT?: string;
}

export interface Recipient {
  platform: "ios" | "android";
  token: string;
  sandbox?: boolean;
}

export interface Notice {
  kind: "card" | "ended";
  project: string;
  lane: string;
  to: Recipient[];
}

/** What a phone shows when it has no names to put in: iOS shows these as sent. */
const FALLBACK: Record<Notice["kind"], string> = { card: "A lane needs you.", ended: "A turn ended." };
const ID = /^[A-Za-z0-9_.:-]{1,128}$/;
const MS = 1000;
/** Apple's and Google's tokens are good for an hour; asked again a few minutes before. */
const TOKEN_FOR_MS = 50 * 60 * MS;

/** A notice as a computer sent it, or nothing for anything that is not one. */
export function readNotice(value: unknown): Notice | undefined {
  const n = value as Partial<Notice> | null;
  if (!n || (n.kind !== "card" && n.kind !== "ended") || !ID.test(n.project ?? "") || !ID.test(n.lane ?? "")) return undefined;
  if (!Array.isArray(n.to) || n.to.length === 0 || n.to.length > protocol.max_phones) return undefined;
  const to = n.to.filter((r) => (r.platform === "ios" || r.platform === "android") && typeof r.token === "string" && /^[A-Za-z0-9:_-]{1,4096}$/.test(r.token));
  return to.length === n.to.length ? { kind: n.kind, project: n.project!, lane: n.lane!, to } : undefined;
}

const b64url = (bytes: ArrayBuffer | Uint8Array) =>
  btoa(String.fromCharCode(...new Uint8Array(bytes))).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
const text64 = (value: unknown) => b64url(new TextEncoder().encode(JSON.stringify(value)));

/** A PEM key's DER bytes. */
function der(pem: string): Uint8Array {
  const body = pem.replace(/-----[A-Z ]+-----/g, "").replace(/\s+/g, "");
  return Uint8Array.from(atob(body), (c) => c.charCodeAt(0));
}

/** A signed JWT. ES256 for Apple, RS256 for Google; WebCrypto's ECDSA signature is the raw form JWT wants. */
async function jwt(header: object, claims: object, pem: string, alg: "ES256" | "RS256"): Promise<string> {
  const params = alg === "ES256" ? { name: "ECDSA", namedCurve: "P-256" } : { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" };
  const key = await crypto.subtle.importKey("pkcs8", der(pem), params, false, ["sign"]);
  const signing = `${text64(header)}.${text64(claims)}`;
  const sign = alg === "ES256" ? { name: "ECDSA", hash: "SHA-256" } : { name: "RSASSA-PKCS1-v1_5" };
  const signature = await crypto.subtle.sign(sign, key, new TextEncoder().encode(signing));
  return `${signing}.${b64url(signature)}`;
}

/** Signed tokens kept for this isolate's life, never stored: an hour's use each. */
const held = new Map<string, { value: string; until: number }>();
async function cached(name: string, make: () => Promise<string>): Promise<string> {
  const now = Date.now();
  const kept = held.get(name);
  if (kept && kept.until > now) return kept.value;
  const value = await make();
  held.set(name, { value, until: now + TOKEN_FOR_MS });
  return value;
}

/** Forget the signed tokens (tests). */
export const forgetTokens = () => held.clear();

async function apple(env: PushEnv, notice: Notice, to: Recipient, send: typeof fetch): Promise<boolean> {
  const token = await cached("apns", () =>
    jwt({ alg: "ES256", kid: env.APNS_KEY_ID }, { iss: env.APNS_TEAM_ID, iat: Math.floor(Date.now() / MS) }, env.APNS_P8!, "ES256"),
  );
  const host = to.sandbox ? "api.sandbox.push.apple.com" : "api.push.apple.com";
  const body = {
    aps: { alert: { title: "Oya Factory", body: FALLBACK[notice.kind] }, sound: "default", "thread-id": notice.lane },
    kind: notice.kind,
    project: notice.project,
    lane: notice.lane,
  };
  const answer = await send(`https://${host}/3/device/${to.token}`, {
    method: "POST",
    headers: {
      authorization: `bearer ${token}`,
      "apns-topic": env.APNS_TOPIC ?? "",
      "apns-push-type": "alert",
      "apns-collapse-id": `${notice.lane}:${notice.kind}`.slice(0, 64),
    },
    body: JSON.stringify(body),
  });
  // 410: the app is gone from that phone. 400 BadDeviceToken: never a token for this app.
  if (answer.status === 410) return false;
  if (answer.status === 400) return !(await answer.text()).includes("BadDeviceToken");
  return true;
}

async function google(env: PushEnv, notice: Notice, to: Recipient, send: typeof fetch): Promise<boolean> {
  const account = JSON.parse(env.FCM_SERVICE_ACCOUNT!) as { client_email: string; private_key: string; project_id: string };
  const access = await cached("fcm", async () => {
    const now = Math.floor(Date.now() / MS);
    const assertion = await jwt(
      { alg: "RS256", typ: "JWT" },
      { iss: account.client_email, scope: "https://www.googleapis.com/auth/firebase.messaging", aud: "https://oauth2.googleapis.com/token", iat: now, exp: now + 3600 },
      account.private_key,
      "RS256",
    );
    const answer = await send("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion }).toString(),
    });
    return ((await answer.json()) as { access_token: string }).access_token;
  });
  // Data only: the app builds the notification itself, with the names it has.
  const message = { message: { token: to.token, data: { kind: notice.kind, project: notice.project, lane: notice.lane }, android: { priority: "high", collapse_key: `${notice.lane}:${notice.kind}` } } };
  const answer = await send(`https://fcm.googleapis.com/v1/projects/${account.project_id}/messages:send`, {
    method: "POST",
    headers: { authorization: `Bearer ${access}`, "content-type": "application/json" },
    body: JSON.stringify(message),
  });
  return answer.status !== 404;
}

/** Whether this relay has the keys for `platform`. */
export function configured(env: PushEnv, platform: Recipient["platform"]): boolean {
  return platform === "ios" ? !!(env.APNS_P8 && env.APNS_KEY_ID && env.APNS_TEAM_ID && env.APNS_TOPIC) : !!env.FCM_SERVICE_ACCOUNT;
}

/** Send `notice` to each of its phones. Returns the tokens that no longer reach one. */
export async function deliver(env: PushEnv, notice: Notice, send: typeof fetch = fetch): Promise<string[]> {
  const dead: string[] = [];
  await Promise.all(
    notice.to.map(async (to) => {
      if (!configured(env, to.platform)) return;
      try {
        const alive = to.platform === "ios" ? await apple(env, notice, to, send) : await google(env, notice, to, send);
        if (!alive) dead.push(to.token);
      } catch {
        // A push that could not be sent is dropped: it is a nudge, and the app reads the truth.
      }
    }),
  );
  return dead;
}
