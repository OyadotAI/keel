// Pairing and working on the computer's own network: plain requests to the address that served
// the page, no relay, no code to confirm.
import { afterEach, expect, test } from "vitest";
import { start, type Controller } from "../src/controller";
import { Direct } from "../src/direct";
import type { Status } from "../src/connection";
import { text, utf8 } from "../src/bytes";

let app: Controller | undefined;
afterEach(() => app?.close());

interface Call {
  path: string;
  method: string;
  auth: string | null;
  body: unknown;
}

/** A pretend gateway on the same address: answers by path, and can be switched off. */
function gateway(routes: (call: Call) => { status?: number; json?: unknown; text?: string }) {
  const calls: Call[] = [];
  const world = { down: false };
  const ask = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (world.down) throw new TypeError("Failed to fetch");
    const headers = new Headers(init?.headers);
    const body = init?.body ? JSON.parse(text(init.body as Uint8Array)) : undefined;
    const call = { path: String(input), method: init?.method ?? "GET", auth: headers.get("authorization"), body };
    calls.push(call);
    const answer = routes(call);
    return new Response(answer.text ?? JSON.stringify(answer.json ?? null), { status: answer.status ?? 200 });
  }) as typeof fetch;
  return { ask, calls, world };
}

const until = async (check: () => unknown) => {
  for (let waited = 0; !check(); waited += 2) {
    if (waited > 1500) throw new Error("the page never got there");
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
};

test("a scanned code pairs at once and lists what is open, with no code to confirm", async () => {
  const far = gateway((call) => {
    if (call.path === "/api/pair/complete") return { json: { token: "tok", device_id: "d" } };
    if (call.path === "/api/projects") return call.auth === "Bearer tok" ? { json: [{ id: "p1", name: "storefront" }] } : { status: 401 };
    return { json: [] };
  });
  let kept: unknown;
  const seen: string[] = [];
  app = start({ direct: true, r: "", k: "", name: "Studio Mac", secret: "482913" }, { dial: () => { throw new Error("dialled a relay"); }, ask: far.ask, keep: (next) => (kept = next), deviceName: "Phone" });
  app.store.subscribe(() => seen.push(app!.store.get().pair.kind));
  await until(() => app!.store.get().projects);
  expect(far.calls[0]).toMatchObject({ path: "/api/pair/complete", method: "POST", body: { code: "482913", device_name: "Phone" } });
  expect(kept).toMatchObject({ direct: true, token: "tok", confirmed: true });
  expect(seen).not.toContain("waiting");
  expect(app.store.get().projects![0].name).toBe("storefront");
});

test("a code the computer will not take says so, and is not the 4G sentence", async () => {
  const far = gateway(() => ({ status: 403, text: "That code is wrong, expired or used." }));
  app = start({ direct: true, r: "", k: "", name: "Studio Mac", secret: "000000" }, { dial: () => { throw new Error("dialled"); }, ask: far.ask, keep: () => undefined, deviceName: "Phone" });
  await until(() => app!.store.get().pair.kind === "expired");
});

test("a computer that stops answering reads as reconnecting, and comes back by itself", async () => {
  const seen: Status[] = [];
  const far = gateway(() => ({ json: { ok: true } }));
  const direct = new Direct({ ask: far.ask, changed: (status) => seen.push(status), now: () => 7 });
  direct.retry();
  expect(direct.status.kind).toBe("online");
  far.world.down = true;
  await expect(direct.request({ method: "GET", path: "/api/projects" })).rejects.toThrow("reach the computer");
  expect(direct.status).toEqual({ kind: "reconnecting", since: 7 });
  far.world.down = false;
  const answer = await direct.request({ method: "POST", path: "/x", body: utf8("{}") });
  expect(answer.status).toBe(200);
  expect(direct.status.kind).toBe("online");
  let said = "";
  for await (const chunk of answer.body) said += text(chunk);
  expect(JSON.parse(said)).toEqual({ ok: true });
  direct.close();
  await expect(direct.request({ method: "GET", path: "/" })).rejects.toThrow("closed");
});
