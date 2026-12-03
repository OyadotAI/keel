// In the phone app, a `fetch` the page's Wi-Fi/Tailscale transport (`direct.ts`) can use
// unchanged, carried by the app's native code (`mobile/src-tauri/src/direct.rs`). The page in the
// app is served from the app itself, so a real `fetch` to a computer on the local network would
// meet CORS, mixed content and the platforms' rules for plain http.
import { Channel, invoke } from "@tauri-apps/api/core";

type Part = { kind: "data"; bytes: number[] } | { kind: "end" } | { kind: "cut"; reason: string };

let next = 1;

/** Tell the app which computer this phone is paired with on its network: `192.168.1.4:7787`. */
export const pairWith = (address: string) => invoke<void>("direct_address", { address });

/** A `fetch` to the paired computer, by path. The body streams as the computer sends it. */
export async function nativeFetch(input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> {
  const id = next++;
  const channel = new Channel<Part>();
  let push: ((part: Part) => void) | undefined;
  const early: Part[] = [];
  channel.onmessage = (part) => (push ? push(part) : early.push(part));
  const body = init.body ? [...new Uint8Array(init.body as ArrayBuffer | Uint8Array)] : undefined;
  const headers = [...new Headers(init.headers).entries()];
  const ask = { id, method: init.method ?? "GET", path: String(input), headers, body };
  init.signal?.addEventListener("abort", () => void invoke("direct_cancel", { id }));
  const head = await invoke<{ status: number; headers: [string, string][] }>("direct_request", { ask, channel });
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      push = (part) => {
        if (part.kind === "data") controller.enqueue(new Uint8Array(part.bytes));
        else if (part.kind === "end") controller.close();
        else controller.error(new TypeError(part.reason));
      };
      early.splice(0).forEach(push);
    },
    cancel: () => void invoke("direct_cancel", { id }),
  });
  return new Response(stream, { status: head.status, headers: head.headers });
}
