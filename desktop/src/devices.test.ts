// Settings › Devices keeps following the gateway through a restart rather than showing an error.
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { persisting } from "./devices";

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

test("a gateway that comes back within the retries is followed again, and no error is shown", async () => {
  let calls = 0;
  const done = persisting(async () => { calls++; if (calls < 4) throw new Error("Load failed"); }, () => true, 5, 1000);
  await vi.advanceTimersByTimeAsync(3000);
  await expect(done).resolves.toBeUndefined();
  expect(calls).toBe(4);
});

test("one that never comes back is said, after the last try", async () => {
  const done = persisting(async () => { throw new Error("Load failed"); }, () => true, 3, 1000);
  const said = expect(done).rejects.toThrow("Load failed");
  await vi.advanceTimersByTimeAsync(5000);
  await said;
});

test("a connection that worked for a while earns a fresh set of retries when it drops", async () => {
  let calls = 0;
  const done = persisting(async (progressed) => {
    calls++;
    if (calls === 3) progressed();
    if (calls < 6) throw new Error("dropped");
  }, () => true, 3, 1000);
  await vi.advanceTimersByTimeAsync(10_000);
  await expect(done).resolves.toBeUndefined();
  expect(calls).toBe(6);
});

test("leaving the section stops looking", async () => {
  let live = true;
  let calls = 0;
  const done = persisting(async () => { calls++; throw new Error("Load failed"); }, () => live, 10, 1000);
  await vi.advanceTimersByTimeAsync(1000);
  live = false;
  await vi.advanceTimersByTimeAsync(5000);
  await done.catch(() => undefined);
  expect(calls).toBe(2);
});
