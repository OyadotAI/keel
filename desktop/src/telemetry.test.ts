// What the page reports as a failure, and what it leaves out because nothing failed.
import { expect, test } from "vitest";
import { worthReporting } from "./telemetry";

test("the browser's ResizeObserver notice is not reported as a crash", () => {
  expect(worthReporting("ResizeObserver loop completed with undelivered notifications.")).toBe(false);
  expect(worthReporting(new Error("ResizeObserver loop limit exceeded"))).toBe(false);
});

test("a real failure still is", () => {
  expect(worthReporting(new TypeError("Cannot read properties of undefined"))).toBe(true);
  expect(worthReporting("Load failed")).toBe(true);
});
