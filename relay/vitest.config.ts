// Two kinds of test: the relay's run inside workerd, the runtime it deploys to, with a real
// Durable Object; the phone page's run in node, which has the WebCrypto and WebSocket a phone
// browser has.
import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

/**
 * oyabrowser.com for the relay's tests: the account key says what it answers. A key ending in
 * `-then-free` is on a paid plan the first time it is asked about and on none after that.
 */
const asked = new Map<string, number>();
function account(request: Request): Response {
  const key = (request.headers.get("authorization") ?? "").replace("Bearer ", "");
  const times = (asked.get(key) ?? 0) + 1;
  asked.set(key, times);
  if (key.startsWith("revoked")) return new Response("", { status: 401 });
  if (key.startsWith("down") || (key.endsWith("-then-down") && times > 1)) return new Response("", { status: 503 });
  const lapsed = key.endsWith("-then-free") && times > 1;
  return Response.json({ email: "person@oya.test", plan: key.startsWith("free") || lapsed ? "free" : "developer" });
}

export default defineConfig({
  test: {
    projects: [
      {
        // The runner logs that `node:inspector` is unavailable in workerd. It is the runner's
        // own import and not the relay's; the tests run regardless.
        plugins: [cloudflareTest({ wrangler: { configPath: "./wrangler.jsonc" }, miniflare: { bindings: { OYA_API: "https://oya.test", RENEW_AT_MOST_EVERY_SECONDS: "0" }, outboundService: account } })],
        test: { name: "worker", include: ["test/**/*.test.ts"] },
      },
      {
        oxc: { jsx: { runtime: "automatic", importSource: "preact" } },
        test: { name: "phone", environment: "node", include: ["phone/test/**/*.test.{ts,tsx}"] },
      },
    ],
  },
});
