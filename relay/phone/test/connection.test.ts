// Staying connected: which endings are retried, how soon, and which are said and left.
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { Connection, type Status } from "../src/connection";
import { Wire } from "./computer";

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

function setup() {
  const wires: Wire[] = [];
  const seen: Status[] = [];
  const connection = new Connection({
    r: "r",
    k: "k",
    now: () => 5000,
    changed: (status) => seen.push(status),
    dial: () => {
      wires.push(new Wire());
      return wires.at(-1)!.phone;
    },
  });
  connection.retry();
  const closes = async (code: number, reason = "") => {
    wires.at(-1)!.drop(code, reason);
    await vi.advanceTimersByTimeAsync(0);
  };
  return { wires, seen, connection, closes };
}

test("an ordinary drop is retried, a little later each time, up to a ceiling", async () => {
  const { wires, connection, closes } = setup();
  await closes(1006);
  expect(connection.status).toEqual({ kind: "reconnecting", since: 5000 });
  expect(wires).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(1000);
  expect(wires).toHaveLength(2);
  await closes(1006);
  await vi.advanceTimersByTimeAsync(1000);
  expect(wires).toHaveLength(2);
  await vi.advanceTimersByTimeAsync(1000);
  expect(wires).toHaveLength(3);
  // Each wait is exactly the backoff, so no dial is left long enough to time out on its own.
  for (const wait of [4000, 8000, 16_000, 30_000, 30_000]) {
    await closes(1006);
    await vi.advanceTimersByTimeAsync(wait - 1);
    const before = wires.length;
    await vi.advanceTimersByTimeAsync(1);
    expect(wires.length, `after ${wait} ms`).toBe(before + 1);
  }
  expect(wires).toHaveLength(8);
});

test("a computer that reconnected is redialled at once", async () => {
  const { wires, closes } = setup();
  await closes(4409, "replaced");
  await vi.advanceTimersByTimeAsync(0);
  expect(wires).toHaveLength(2);
});

test("an offline computer is said to be offline and asked after slowly", async () => {
  const { wires, connection, closes } = setup();
  await closes(4404, "offline");
  expect(connection.status).toEqual({ kind: "stopped", why: "offline" });
  await expect(connection.request({ method: "GET", path: "/" })).rejects.toThrow("not connected");
  await vi.advanceTimersByTimeAsync(14_000);
  expect(wires).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(1000);
  expect(wires).toHaveLength(2);
});

test("a refusal says which, and is not retried until the person asks", async () => {
  for (const [code, reason, why] of [[4403, "no-plan", "no-plan"], [4403, "signed-out", "signed-out"], [4429, "too many phones", "too-many"]] as const) {
    const { wires, connection, closes } = setup();
    await closes(code, reason);
    expect(connection.status).toEqual({ kind: "stopped", why });
    await vi.advanceTimersByTimeAsync(120_000);
    expect(wires).toHaveLength(1);
    connection.retry();
    expect(wires).toHaveLength(2);
    expect(connection.status).toEqual({ kind: "connecting" });
  }
});

test("a closed connection dials nothing more, and whoever was waiting is told", async () => {
  const { wires, connection, closes } = setup();
  const waiting = connection.request({ method: "GET", path: "/" });
  connection.close();
  await expect(waiting).rejects.toThrow("closed");
  await closes(1006);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(wires).toHaveLength(1);
});

test("a dial that never finishes its handshake is given up and tried again", async () => {
  const { wires, connection } = setup();
  await vi.advanceTimersByTimeAsync(15_000);
  expect(wires[0].closed).toBeDefined();
  expect(connection.status.kind).toBe("reconnecting");
  await vi.advanceTimersByTimeAsync(1000);
  expect(wires).toHaveLength(2);
});
