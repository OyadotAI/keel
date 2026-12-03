// The calls the page makes to the computer, as the desktop window makes them: the same paths
// and bodies (`docs/mobile-api.md`), carried over the sealed session with the phone's token.
import { text, utf8 } from "./bytes";
import type { Connection } from "./connection";
import { events, type ServerEvent } from "./sse";

/** The most a plain (not streamed) answer may be; nothing the page asks for is near it. */
const MOST = 2 * 1024 * 1024;
const OK = 200;
const MULTIPLE_CHOICES = 300;
/** The token is not one the computer accepts: not confirmed yet, or the phone was removed. */
export const UNAUTHORIZED = 401;

/** The computer answered, and the answer was a refusal. `message` is its own sentence. */
export class Refused extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = "Refused";
  }
}

export interface Api {
  get<T>(path: string): Promise<T>;
  post<T>(path: string, body?: unknown): Promise<T>;
  /** An event stream. Ends when the stream does; throws when it is cut. `stop` ends it early. */
  stream(path: string): { events: AsyncGenerator<ServerEvent>; stop(): void };
}

/** `token` is read on every call: it is learned while the page is already connected. */
export function api(connection: Connection, token: () => string | undefined, unauthorized: () => void): Api {
  const headers = (json: boolean): [string, string][] => [
    ...(token() ? ([["authorization", `Bearer ${token()}`]] as [string, string][]) : []),
    ...(json ? ([["content-type", "application/json"]] as [string, string][]) : []),
  ];
  async function whole(body: AsyncIterable<Uint8Array>, cancel: () => void): Promise<string> {
    let said = "";
    for await (const chunk of body) {
      said += text(chunk);
      if (said.length > MOST) {
        cancel();
        throw new Refused(0, "The answer was too large.");
      }
    }
    return said;
  }
  async function ask(method: string, path: string, body?: unknown) {
    const answer = await connection.request({ method, path, headers: headers(body !== undefined), body: body === undefined ? undefined : utf8(JSON.stringify(body)) });
    if (answer.status >= OK && answer.status < MULTIPLE_CHOICES) return answer;
    const said = await whole(answer.body, answer.cancel);
    if (answer.status === UNAUTHORIZED) unauthorized();
    throw new Refused(answer.status, said);
  }
  async function json<T>(method: string, path: string, body?: unknown): Promise<T> {
    const answer = await ask(method, path, body);
    const said = await whole(answer.body, answer.cancel);
    return (said ? JSON.parse(said) : undefined) as T;
  }
  return {
    get: (path) => json("GET", path),
    post: (path, body) => json("POST", path, body ?? {}),
    stream(path) {
      let cancel: (() => void) | undefined;
      let stopped = false;
      async function* read() {
        const answer = await ask("GET", path);
        cancel = answer.cancel;
        if (stopped) return cancel();
        yield* events(answer.body);
      }
      return { events: read(), stop: () => ((stopped = true), cancel?.()) };
    },
  };
}
