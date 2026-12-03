// Talking to one project's daemon. Every request has a ceiling (`ORDINARY`, the same 90 s the
// Swift client kept); the streams are the one deliberate exception and live in `stream.worker.ts`.
import { report } from "./telemetry";

export interface Endpoint {
  port: number;
  /// Sent on every request. The webview's origin is shared with every Tauri app on the machine;
  /// this is what makes a request this app's (`pair::app_token` in the daemon).
  token: string;
}

export const ORDINARY = 90_000;

/** A rejected request is distinct from a lost response, so an unsent draft can be corrected. */
export class HttpError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}
const CLIENT_ERROR_START = 400;
const SERVER_ERROR_START = 500;

/** A client rejection confirms that the daemon did not accept this submission. */
export function isRejected(error: unknown): error is HttpError {
  return error instanceof HttpError && error.status >= CLIENT_ERROR_START && error.status < SERVER_ERROR_START;
}

type Params = Record<string, string | number | boolean | null | undefined>;

/// A query string. `encodeURIComponent` writes `+` as `%2B`, which matters: the daemon reads a
/// bare `+` as a space, so a prompt saying "C++" arrived as "C  ".
export function query(params: Params = {}): string {
  const parts = Object.entries(params)
    .filter(([, v]) => v !== undefined && v !== null && v !== "")
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`);
  return parts.length ? `?${parts.join("&")}` : "";
}

/// Where the daemon's tunnel (`tunnel.rs`) carries a GET stream: `/api/stream?path=<path and
/// query>` over ws://, so the stream holds none of WebKit's six HTTP connections per daemon.
export function tunnelled(url: string): string {
  const u = new URL(url);
  return `ws://${u.host}/api/stream?path=${encodeURIComponent(u.pathname + u.search)}`;
}

export function url(ep: Endpoint, path: string, params?: Params): string {
  return `http://127.0.0.1:${ep.port}${path}${query(params)}`;
}

async function request<T>(ep: Endpoint, method: string, path: string, params?: Params, body?: unknown, timeout = ORDINARY): Promise<T> {
  // A failed answer the daemon reports itself (`report_failures`); no answer at all only the page sees.
  const response = await fetch(url(ep, path, params), {
    method,
    headers: {
      Authorization: `Bearer ${ep.token}`,
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(timeout),
  }).catch((e: unknown) => {
    report(e, { failure: "daemon-unreachable", route: path.replace(/[0-9a-f-]{8,}/gi, ":id"), method }, "warning");
    throw e;
  });
  const text = await response.text();
  // The daemon answers a failure in plain text that says what went wrong; that is the message.
  if (!response.ok) throw new HttpError(text || `${method} ${path}: ${response.status}`, response.status);
  return (text ? JSON.parse(text) : undefined) as T;
}

export const get = <T>(ep: Endpoint, path: string, params?: Params, timeout = ORDINARY) => request<T>(ep, "GET", path, params, undefined, timeout);
export const post = <T>(ep: Endpoint, path: string, body?: unknown, params?: Params, timeout = ORDINARY) =>
  request<T>(ep, "POST", path, params, body, timeout);

export const del = <T>(ep: Endpoint, path: string, params?: Params, timeout = ORDINARY) => request<T>(ep, "DELETE", path, params, undefined, timeout);

export async function getBlob(ep: Endpoint, path: string, params?: Params): Promise<Blob> {
  const response = await fetch(url(ep, path, params), { headers: { Authorization: `Bearer ${ep.token}` }, signal: AbortSignal.timeout(ORDINARY) });
  if (!response.ok) throw new Error(await response.text() || `GET ${path}: ${response.status}`);
  return response.blob();
}

/// A URL this window may frame (the CSP's `frame-src`), with `0.0.0.0` — "every interface", which
/// is what a server bound with `--host 0.0.0.0` prints — read as this machine. `null` for anything
/// else, which is shown as a link rather than as a frame the webview would silently refuse.
export function frameable(raw: string): string | null {
  try {
    const u = new URL(raw);
    if (u.hostname === "0.0.0.0") u.hostname = "127.0.0.1";
    const local = ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname);
    const https = u.protocol === "https:" && u.hostname !== "[::1]";
    return local && (u.protocol === "http:" || https) ? u.toString() : null;
  } catch {
    return null;
  }
}
