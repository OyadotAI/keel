// The plan check: which accounts are relayed, what each refusal is called, and that a server
// that cannot be asked is never mistaken for an account that may not.
import { expect, it } from "vitest";
import { entitled, type Env } from "../src/plan";
import config from "../wrangler.jsonc?raw";

const env = { OYA_API: "https://oya.test" } as Env;
const answering = (status: number, body: unknown = {}) => {
  const asked: Request[] = [];
  const ask = (async (url: RequestInfo | URL, init?: RequestInit) => {
    asked.push(new Request(url as string, init));
    return new Response(JSON.stringify(body), { status });
  }) as typeof fetch;
  return { ask, asked };
};

it("relays an account on a paid plan, asking its own server with its key", async () => {
  for (const plan of ["developer", "startup"]) {
    const { ask, asked } = answering(200, { email: "a@b.test", plan });
    expect(await entitled("key-1", env, ask)).toEqual({ ok: true });
    expect(asked[0].url).toBe("https://oya.test/api/auth/whoami");
    expect(asked[0].headers.get("authorization")).toBe("Bearer key-1");
  }
});

it("says no plan for a free account, a plan it does not know, and none at all", async () => {
  for (const plan of ["free", "enterprise-of-tomorrow", null, undefined, 7]) {
    expect(await entitled("k", env, answering(200, { plan }).ask)).toEqual({ ok: false, reason: "no-plan" });
  }
});

it("says signed out with no key, or one the server refuses", async () => {
  const { ask, asked } = answering(200, { plan: "startup" });
  expect(await entitled(null, env, ask)).toEqual({ ok: false, reason: "signed-out" });
  expect(await entitled("", env, ask)).toEqual({ ok: false, reason: "signed-out" });
  expect(asked).toHaveLength(0);
  expect(await entitled("revoked", env, answering(401).ask)).toEqual({ ok: false, reason: "signed-out" });
});

it("never calls an outage a verdict", async () => {
  const unchecked = { ok: false, reason: "unchecked" };
  for (const status of [500, 502, 429, 403]) expect(await entitled("k", env, answering(status).ask)).toEqual(unchecked);
  const down = (async () => { throw new Error("no route"); }) as unknown as typeof fetch;
  expect(await entitled("k", env, down)).toEqual(unchecked);
  const garbled = (async () => new Response("<html>")) as unknown as typeof fetch;
  expect(await entitled("k", env, garbled)).toEqual(unchecked);
  expect(await entitled("k", {} as Env, answering(200, { plan: "startup" }).ask)).toEqual(unchecked);
});

// The switch that lets `wrangler dev` relay anyone must not be reachable where real people
// connect: it is written in no configuration, and an environment that asks ignores it.
it("cannot be made a free relay by a variable or a bare deploy", async () => {
  const parsed = JSON.parse(config.replace(/^\s*\/\/.*$/gm, "")) as { vars?: Record<string, string>; env: Record<string, { vars?: Record<string, string> }> };
  expect(config).not.toMatch(/"PLAN_CHECK"/);
  expect(parsed.vars?.OYA_API).toBeUndefined();
  for (const name of ["dev", "prod"]) expect(parsed.env[name].vars?.OYA_API, name).toBe("https://oyabrowser.com");
  // And each deployed environment limits how often one address may dial.
  for (const name of ["dev", "prod"]) expect((parsed.env[name] as { ratelimits?: { name: string }[] }).ratelimits?.[0].name, name).toBe("DIALS");
  const off = { PLAN_CHECK: "off" } as Env;
  expect(await entitled(null, off)).toEqual({ ok: true });
  expect(await entitled(null, { ...off, OYA_API: "https://oya.test" })).toEqual({ ok: false, reason: "signed-out" });
  expect(await entitled("k", {} as Env)).toEqual({ ok: false, reason: "unchecked" });
});
