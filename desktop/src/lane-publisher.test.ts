// The daemon is told a project's lanes when they change and on connect, and nothing else.
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createLanePublisher, publishable } from "./lane-publisher";

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

function setup() {
  const state = {
    projects: { "/p": { lanes: ["b", "a"] }, "/q": { lanes: [] } },
    lanes: { a: { id: "a", title: "First", draft: "secret words" }, b: { id: "b", title: "Second", agent: "codex", interface: "terminal", session: "s" } } as Record<string, { id: string; title: string }>,
  };
  const listeners: (() => void)[] = [];
  const post = vi.fn(async () => ({}));
  const now = createLanePublisher({ read: () => state, endpoint: (path) => (path === "/closed" ? undefined : { port: 1, token: "t" }), post, subscribe: (l) => listeners.push(l) });
  return { state, post, now, change: () => listeners.forEach((l) => l()) };
}

test("a lane is published by name and kind, in sidebar order, without its draft", () => {
  const { state } = setup();
  const lanes = publishable(state, "/p");
  expect(lanes.map((l) => l.id)).toEqual(["b", "a"]);
  expect(lanes[1]).toMatchObject({ agent: "claude", interface: "chat", known: false });
  expect(JSON.stringify(lanes)).not.toContain("secret");
});

test("a burst of changes is one request per project, and no change is none", async () => {
  const { state, post, change } = setup();
  change(); change();
  await vi.runAllTimersAsync();
  expect(post).toHaveBeenCalledTimes(2);
  change();
  await vi.runAllTimersAsync();
  expect(post).toHaveBeenCalledTimes(2);
  state.lanes.a = { id: "a", title: "Renamed" };
  change();
  await vi.runAllTimersAsync();
  expect(post).toHaveBeenCalledTimes(3);
});

test("a connect publishes again even when nothing changed", async () => {
  const { post, now } = setup();
  now("/p"); now("/p");
  await vi.runAllTimersAsync();
  expect(post).toHaveBeenCalledTimes(2);
});

test("a project whose daemon is not running is not published, and nothing starts one", async () => {
  const { post, now } = setup();
  now("/closed");
  await vi.runAllTimersAsync();
  expect(post).not.toHaveBeenCalled();
});

test("a lane says whether its transcript can be followed, so a phone can open it read-only", () => {
  const { state } = setup();
  (state.lanes.b as Record<string, unknown>).known = true;
  const [b, a] = publishable(state, "/p");
  expect(b.follows).toBe(true);
  expect(a.follows).toBe(false);
});
