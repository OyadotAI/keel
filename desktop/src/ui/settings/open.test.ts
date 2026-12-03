// A section asked for is handed over once, so the next plain open of Settings starts at the top.
import { expect, it, vi } from "vitest";
const set = vi.hoisted(() => vi.fn());
vi.mock("../../store", () => ({ useStore: { setState: set } }));
import { openSettings, takeWanted } from "./open";

it("opens Settings at the section asked for, once", () => {
  expect(takeWanted()).toBeUndefined();
  openSettings("devices");
  expect(set).toHaveBeenCalledWith({ settings: true, extensions: false, creating: false });
  expect(takeWanted()).toBe("devices");
  expect(takeWanted()).toBeUndefined();
});
