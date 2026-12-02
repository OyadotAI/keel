// Update retries retain their ordering and identify the branded app in recovery messages.
import { beforeEach, expect, it, vi } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

const mocks = vi.hoisted(() => ({ check: vi.fn(), invoke: vi.fn(), relaunch: vi.fn() }));
vi.mock("@tauri-apps/plugin-updater", () => ({ check: mocks.check }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke }));
// The recovery sentence differs by OS; these tests pin the macOS one wherever they run.
vi.mock("./keys", () => ({ MAC: true }));
vi.mock("@tauri-apps/plugin-process", () => ({ relaunch: mocks.relaunch }));
vi.mock("react", async (original) => ({
  ...await original<typeof import("react")>(),
  useSyncExternalStore: (_subscribe: unknown, snapshot: () => unknown) => snapshot(),
}));

beforeEach(() => { vi.resetModules(); vi.resetAllMocks(); });

it("downloads once, then stops agents, installs and relaunches only on request", async () => {
  const order: string[] = [];
  const download = vi.fn(async () => { order.push("download"); });
  const install = vi.fn(async () => { order.push("install"); });
  mocks.check.mockResolvedValue({ version: "9.0.0", download, install });
  mocks.invoke.mockImplementation(async (command: string) => { if (command === "stop_all") order.push("stop"); });
  mocks.relaunch.mockImplementation(async () => { order.push("relaunch"); });
  const update = await import("./update");
  await update.check();
  await update.check();
  expect(mocks.check).toHaveBeenCalledTimes(1);
  expect(order).toEqual(["download"]);
  await Promise.all([update.restart(), update.restart(), update.check()]);
  expect(order).toEqual(["download", "stop", "install", "relaunch"]);
  expect(mocks.invoke).toHaveBeenCalledWith("stop_all");
});

it("a package install says a version is out and never downloads it", async () => {
  const download = vi.fn();
  mocks.check.mockResolvedValue({ version: "9.0.0", download, install: vi.fn() });
  mocks.invoke.mockImplementation(async (command: string) => (command === "self_update" ? false : undefined));
  const update = await import("./update");
  await update.check();
  expect(download).not.toHaveBeenCalled();
  function State() { return createElement("p", null, update.useUpdate().state); }
  expect(renderToStaticMarkup(createElement(State))).toContain("available");
  await update.restart();
  expect(mocks.invoke).not.toHaveBeenCalledWith("stop_all");
});

it("never stops agents or installs when the download failed", async () => {
  const install = vi.fn();
  mocks.check.mockResolvedValue({ version: "9.0.0", download: vi.fn().mockRejectedValue(new Error("offline")), install });
  const update = await import("./update");
  await update.check();
  await update.restart();
  expect(mocks.invoke).not.toHaveBeenCalledWith("stop_all");
  expect(install).not.toHaveBeenCalled();
});

it("allows a fresh check after installation fails, without relaunching", async () => {
  const install = vi.fn().mockRejectedValueOnce(new Error("read-only volume")).mockResolvedValue(undefined);
  mocks.check.mockResolvedValue({ version: "9.0.0", download: vi.fn(), install });
  const update = await import("./update");
  await update.check();
  await update.restart();
  expect(mocks.relaunch).not.toHaveBeenCalled();
  function Failure() {
    const state = update.useUpdate();
    return createElement("p", null, state.state === "failed" ? state.why : state.state);
  }
  expect(renderToStaticMarkup(createElement(Failure))).toContain("Move Oya Factory to Applications and try again.");
  await update.restart();
  expect(install).toHaveBeenCalledTimes(1);
  await update.check();
  await update.restart();
  expect(mocks.relaunch).toHaveBeenCalledTimes(1);
});
