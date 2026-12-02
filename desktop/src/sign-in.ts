// Signing an agent's CLI back in from a chat lane. A chat turn runs through the SDK, where
// `/login` is not a command ("isn't available in this environment"), so the sign-in runs in the
// lane's own terminal instead: a real PTY, where the CLI can open the browser and wait for it.
import type { Agent } from "./store";
import { runQuickCommand } from "./quick-commands";

/// Each agent's own sign-in command. Antigravity has no login subcommand (agy 1.4.4): running
/// `agy` itself starts its Google sign-in, which is what the daemon's own message tells people.
const SIGN_IN: Record<Agent, string> = {
  claude: "claude auth login",
  codex: "codex login",
  antigravity: "agy",
  opencode: "opencode auth login",
};

/// The CLIs' signed-out wording: Claude's "Not logged in · Please run /login", "Invalid API key",
/// Codex's and OpenCode's "not signed in" / "auth login", and the daemon's own for Antigravity,
/// "Antigravity isn't signed in" (`AGY_SIGNED_OUT`).
const SIGNED_OUT = /not logged in|please run \/login|invalid api key|not signed in|isn['’]t signed in|auth login|unauthorized/i;

/// Whether a failure is the agent being signed out, which a button can fix.
export function signedOut(message: string): boolean {
  return SIGNED_OUT.test(message);
}

/// A turn's failures as they are drawn: a signed-out agent says so more than once in one turn
/// (the CLI's "Not logged in", then the result that carries it again), and each became its own
/// sign-in button. One sign-in however many times it was said, and no message twice.
export function distinct(messages: string[]): string[] {
  let offered = false;
  return messages.filter((message, i) => {
    if (!signedOut(message)) return messages.indexOf(message) === i;
    if (offered) return false;
    return (offered = true);
  });
}

/// The command that signs `agent` in.
export function signInCommand(agent: Agent): string {
  return SIGN_IN[agent];
}

/// Runs the agent's sign-in in the lane's terminal, opening it. True, so a caller can chain on it.
export function signIn(lane: string, agent: Agent): true {
  runQuickCommand(lane, { name: "Sign in", command: SIGN_IN[agent] }, () => window.dispatchEvent(new Event(OPEN_SHELL)));
  return true;
}

/// The window event that asks the app to show the lane's terminal.
export const OPEN_SHELL = "keel:open-shell";
