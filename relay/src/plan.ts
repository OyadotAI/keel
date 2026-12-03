// Whether a computer may use the relay: the one place the paid plan is decided.
//
// It is decided here, on the relay, and not in the app: the app is open source, and a check a
// person can delete from their own build is not a check. The computer presents the key of the
// Oya account it is signed in to (oyabrowser.com), and this asks that account's own server
// what plan it is on. The key is used for that one request and kept nowhere: not in storage,
// not in a log, not in a socket's attachment.
import protocol from "../protocol.json";

import type { PushEnv } from "./push";

export interface Env extends PushEnv {
  COMPUTER: DurableObjectNamespace;
  /** The phone page's built files (`public/`). */
  ASSETS: Fetcher;
  /**
   * How often one address may dial as a computer. Each dial asks oyabrowser.com about a key,
   * and anyone can mint a rendezvous id, so without this the relay is a way to test stolen
   * keys from Cloudflare's addresses. Absent in tests and in `wrangler dev`.
   */
  DIALS?: RateLimit;
  /** How many notices one computer may ask for: a turn ends, a card waits; not hundreds a minute. */
  PUSHES?: RateLimit;
  /** Where accounts live: `https://oyabrowser.com`. */
  OYA_API?: string;
  /**
   * `off` lets every computer through without asking: for `wrangler dev` alone, passed on its
   * command line and written in no configuration. Ignored wherever `OYA_API` is set, so no
   * deployed environment can be switched to free by a variable.
   */
  PLAN_CHECK?: string;
  /** The least time between two plan checks on one connection; `protocol.json` has the default. */
  RENEW_AT_MOST_EVERY_SECONDS?: string;
}

/** Why a computer is not relayed. `unchecked`: the account's server could not be asked. */
export type Reason = "signed-out" | "no-plan" | "unchecked";
export type Entitlement = { ok: true } | { ok: false; reason: Reason };

/** The plans that include 4G. A plan this does not know is not one of them. */
const PAID = new Set(["developer", "startup"]);
/** Shorter than the computer's own wait for an answer to its dial. */
const ASK_MS = 5000;
const UNAUTHORIZED = 401;

const refused = (reason: Reason): Entitlement => ({ ok: false, reason });

/** Whether the account `key` belongs to may be relayed. Never throws, and logs nothing. */
export async function entitled(key: string | null, env: Env, ask: typeof fetch = fetch): Promise<Entitlement> {
  if (env.PLAN_CHECK === "off" && !env.OYA_API) return { ok: true };
  if (!key) return refused("signed-out");
  if (!env.OYA_API) return refused("unchecked");
  try {
    const answer = await ask(`${env.OYA_API}/api/auth/whoami`, {
      headers: { authorization: `Bearer ${key}` },
      // Not followed: an answer from anywhere else is not this server's answer.
      redirect: "manual",
      signal: AbortSignal.timeout(ASK_MS),
    });
    if (answer.status === UNAUTHORIZED) return refused("signed-out");
    // An outage is not a verdict: saying "no plan" for it would pause a paying person's phones.
    if (!answer.ok) return refused("unchecked");
    const { plan } = (await answer.json()) as { plan?: unknown };
    return typeof plan === "string" && PAID.has(plan) ? { ok: true } : refused("no-plan");
  } catch {
    return refused("unchecked");
  }
}

/** The header a computer presents its account key in; `Authorization` carries its own secret. */
export const ACCOUNT_HEADER = protocol.account_header;
