// Cards on a lane: approving a plan hands off to an edit turn, and a card the daemon no longer holds never stays answerable.
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import type { Lane } from "./store";

const mocks = vi.hoisted(() => ({ post: vi.fn(), get: vi.fn(), open: vi.fn(), invoke: vi.fn(), needsYou: vi.fn() }));
vi.mock("./api", async (original) => ({ ...await original<typeof import("./api")>(), post: mocks.post, get: mocks.get }));
vi.mock("./streams", () => ({ open: mocks.open }));
vi.mock("./notify", () => ({ notify: vi.fn(), needsYou: mocks.needsYou }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke }));
const ep = { port: 12345, token: "fixture" };

async function fixture() {
  const { useStore } = await import("./store");
  const lane: Lane = { id: "test", project: "/repo", title: "Test", interface: "chat", agent: "claude", known: false, isolated: false, jobs: [], queued: [], conv: { turns: [] }, running: false, loaded: true, pending: [], draft: "Hello" };
  useStore.setState({ lanes: { test: lane }, projects: { "/repo": { path: "/repo", name: "Repo", lanes: ["test"], endpoint: ep } }, order: ["/repo"], active: "test", prepare: async () => ({ ep }) });
  return useStore;
}

beforeEach(() => {
  vi.resetModules(); vi.clearAllMocks(); vi.useFakeTimers();
  const saved = new Map<string, string>();
  vi.stubGlobal("localStorage", { getItem: (k: string) => saved.get(k) ?? null, setItem: (k: string, v: string) => saved.set(k, v) });
  mocks.open.mockReturnValue({ close: vi.fn() });
  mocks.get.mockResolvedValue([]);
  mocks.invoke.mockResolvedValue(ep);
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

/** Let a send's few awaits (the endpoint, the shared-tree check, the post) run, without timers. */
const settle = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };

describe("plan approval handoff", () => {
  const plan = { id: "plan-write", lane: "test", tool: "ExitPlanMode", command: "", rules: [], input: { plan: "Add the export button" }, session_id: "session" };

  async function planning() {
    const store = await fixture();
    store.setState((s) => ({ lanes: { test: { ...s.lanes.test, mode: "plan", running: true, managed: true, pending: [plan] } } }));
    store.getState().load("test");
    await Promise.resolve();
    const stream = mocks.open.mock.calls.find(([url]) => url.includes("/api/chat/events"))!;
    stream[2]([{ event: "caught-up", data: { running: true } }]);
    return { store, idle: () => stream[2]([{ event: "record", data: { seq: 1, event: "idle", data: null } }]) };
  }

  it("sends the hook sentinel and automatically builds the approved plan after idle", async () => {
    const { store, idle } = await planning();
    mocks.post.mockResolvedValue({ ok: true, accepted: true, running: true });
    await store.getState().answer("test", plan, "allow");
    expect(mocks.post).toHaveBeenCalledWith(ep, "/api/approve/answer", expect.objectContaining({ answer: "keel:plan-approved", rules: [] }));
    expect(store.getState().lanes.test).toMatchObject({ mode: "acceptEdits", draft: "Hello", pending: [] });
    expect(mocks.post).toHaveBeenCalledOnce();
    expect(JSON.parse(localStorage.getItem("keel.layout.v1")!).lanes[0]).toMatchObject({ mode: "acceptEdits", queued: [{ text: expect.stringContaining("Add the export button") }] });
    idle();
    await settle();
    expect(mocks.post).toHaveBeenLastCalledWith(ep, "/api/chat/send", expect.objectContaining({ mode: "acceptEdits", prompt: expect.stringContaining("Implement the plan I approved") }));
    expect(store.getState().lanes.test.draft).toBe("Hello");
  });

  it("holds queued work when idle arrives before the approval response", async () => {
    const { store, idle } = await planning();
    store.setState((s) => ({ lanes: { test: { ...s.lanes.test, queued: [{ id: "later", text: "Later task", attachments: [] }] } } }));
    let accept!: (value: { ok: boolean }) => void;
    mocks.post.mockImplementationOnce(() => new Promise((resolve) => { accept = resolve; }));
    mocks.post.mockResolvedValue({ accepted: true, running: true });
    const answering = store.getState().answer("test", plan, "allow");
    idle();
    expect(mocks.post).toHaveBeenCalledOnce();
    accept({ ok: true });
    await answering; await settle();
    expect(mocks.post).toHaveBeenLastCalledWith(ep, "/api/chat/send", expect.objectContaining({ mode: "acceptEdits", prompt: expect.stringContaining("Implement the plan I approved") }));
    expect(store.getState().lanes.test.queued.map((q) => q.text)).toEqual(["Later task"]);
  });

  it("keeps the plan to approve again when the answer did not arrive", async () => {
    const { store } = await planning();
    mocks.post.mockRejectedValueOnce(new Error("offline"));
    await store.getState().answer("test", plan, "allow");
    expect(store.getState().lanes.test).toMatchObject({ mode: "plan", queued: [], pending: [plan], submitting: false });
    expect(store.getState().lanes.test.error).toContain("Could not approve the plan");
  });

  it("removes a plan that stopped waiting, and says nothing was built", async () => {
    const { store } = await planning();
    mocks.post.mockResolvedValueOnce({ ok: false });
    await store.getState().answer("test", plan, "allow");
    expect(store.getState().lanes.test).toMatchObject({ mode: "plan", queued: [], pending: [], submitting: false });
    expect(store.getState().lanes.test.error).toContain("stopped waiting");
  });

  it("stays in plan mode when the plan is declined", async () => {
    const { store } = await planning();
    mocks.post.mockResolvedValue({ ok: true });
    await store.getState().answer("test", plan, "deny");
    expect(store.getState().lanes.test).toMatchObject({ mode: "plan", queued: [] });
    expect(mocks.post).toHaveBeenCalledWith(ep, "/api/approve/answer", expect.objectContaining({ decision: "deny", answer: "" }));
  });
  it("a reconnect drops the cards the daemon withdrew while the window was away, and keeps the rest", async () => {
    const store = await fixture();
    store.setState((s) => ({ projects: { "/repo": { ...s.projects["/repo"], endpoint: undefined } } }));
    store.getState().load("test"); await vi.waitFor(() => expect(mocks.open.mock.calls.some(([u]) => u.includes("/api/events"))).toBe(true));
    const card = (id: string) => ({ id, lane: "test", tool: "ExitPlanMode", command: "", rules: [], input: {}, session_id: "session" });
    store.setState((s) => ({ lanes: { test: { ...s.lanes.test, pending: [card("gone"), card("held")] } } }));
    mocks.get.mockImplementation(async (_ep: unknown, path: string) => (path === "/api/approve/open" ? [card("held")] : []));
    const events = mocks.open.mock.calls.find(([u]) => u.includes("/api/events"))!;
    events[2]([{ event: "connected", data: null }]);
    await vi.waitFor(() => expect(store.getState().lanes.test.pending.map((p) => p.id)).toEqual(["held"]));
  });
});
