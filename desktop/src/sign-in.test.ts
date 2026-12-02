// The chat offers a sign-in for exactly the agents' signed-out wording, and every agent has a command.
import { expect, it } from "vitest";
import { signedOut, signInCommand } from "./sign-in";

it("reads Claude's and Codex's signed-out messages as signed out, and nothing else", () => {
  expect(signedOut("Not logged in · Please run /login")).toBe(true);
  expect(signedOut("Invalid API key · Please run /login")).toBe(true);
  expect(signedOut("You are not signed in. Run codex login")).toBe(true);
  expect(signedOut("Antigravity isn't signed in. Run agy in a terminal and finish signing in with your Google account, then send again.")).toBe(true);
  expect(signedOut("OpenCode has no provider signed in. Run opencode auth login in a terminal")).toBe(true);
  expect(signedOut("Credit balance is too low")).toBe(false);
});

it("every agent signs in with its own command", () => {
  expect(signInCommand("claude")).toBe("claude auth login");
  expect(signInCommand("codex")).toBe("codex login");
  expect(signInCommand("antigravity")).toBe("agy");
  expect(signInCommand("opencode")).toBe("opencode auth login");
});
