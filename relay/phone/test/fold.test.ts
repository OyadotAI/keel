// The journal fold, the pairing link, and the rule that the page knows no agent by name.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { EMPTY, fold, type LaneView } from "../src/fold";
import { choose, load, looksLikeLink, parse, parseLink, save } from "../src/link";

const record = (seq: number, event: string, data: unknown) => ({ event: "record", data: JSON.stringify({ seq, event, data }) });
const all = (events: { event: string; data: string }[], from: LaneView = EMPTY) => events.reduce(fold, from);

test("records fold in order, and one already folded is skipped", () => {
  const open = record(1, "turn", [{ turn: null, op: "session", id: "s-9" }, { turn: null, op: "open", prompt: "hello" }]);
  const view = all([record(0, "accepted", {}), open, open, { event: "caught-up", data: '{"running":true}' }]);
  expect(view).toMatchObject({ cursor: 1, running: true, loaded: true, session: "s-9" });
  expect(view.conv.turns).toHaveLength(1);
});

test("a journal read from its start replaces what was drawn", () => {
  const stale: LaneView = { ...EMPTY, conv: { turns: [{ id: "old" } as never] } };
  expect(all([record(1, "turn", [{ turn: null, op: "open", prompt: "new" }])], stale).conv.turns.map((t) => t.prompt)).toEqual(["new"]);
});

test("idle ends the turn however it ended, and clears what was asked", () => {
  const card = { id: "c", lane: "l", tool: "Bash", command: "ls", input: {}, session_id: "" };
  const running = all([record(1, "accepted", {}), record(2, "turn", [{ turn: null, op: "open", prompt: "p" }]), record(3, "request", card)]);
  expect(running.asked).toHaveLength(1);
  expect(all([record(4, "resolved", { id: "c" })], running).asked).toEqual([]);
  const idle = all([record(4, "fatal", "Another lane is changing this project's files."), record(5, "idle", null)], running);
  expect(idle).toMatchObject({ running: false, asked: [], error: "Another lane is changing this project's files." });
  expect(idle.conv.turns[0].closed).toBe("interrupted");
  expect(all([record(6, "accepted", {})], idle).error).toBeUndefined();
});

test("a pairing link is read whole or not at all", () => {
  const link = `#v=2&r=${"r".repeat(22)}&k=${"k".repeat(43)}&s=${"0f".repeat(16)}&n=Studio%20Mac`;
  expect(parse(link)).toEqual({ r: "r".repeat(22), k: "k".repeat(43), secret: "0f".repeat(16), name: "Studio Mac" });
  expect(looksLikeLink(link)).toBe(true);
  expect(looksLikeLink("#lane/p1/lane-1")).toBe(false);
  for (const broken of [link.replace("v=2", "v=3"), link.replace("&s=", "&x="), link.replace("r".repeat(22), "short"), "#v=2"]) expect(parse(broken)).toBeUndefined();
  expect(parse(link.replace("&n=Studio%20Mac", ""))!.name).toBe("your computer");
});

test("a pairing is kept and forgotten, and nonsense in storage is no pairing", () => {
  const items = new Map<string, string>();
  const storage = { getItem: (k: string) => items.get(k) ?? null, setItem: (k: string, v: string) => void items.set(k, v), removeItem: (k: string) => void items.delete(k) } as unknown as Storage;
  expect(load(storage)).toBeUndefined();
  const pairing = { r: "r".repeat(22), k: "k".repeat(43), name: "Mac", token: "t", confirmed: true };
  save(storage, pairing);
  expect(load(storage)).toEqual(pairing);
  save(storage, undefined);
  expect(load(storage)).toBeUndefined();
  items.set("oya-factory.pairing", "{not json");
  expect(load(storage)).toBeUndefined();
});

test("a link never replaces a confirmed pairing on its own, and a broken one costs nothing", () => {
  const link = (r: string) => `#v=2&r=${r.repeat(22)}&k=${"k".repeat(43)}&s=${"0f".repeat(16)}&n=${"N".repeat(90)}`;
  const mine = { r: "a".repeat(22), k: "k".repeat(43), name: "Studio Mac", token: "t", confirmed: true };
  expect(choose(undefined, "")).toEqual({ pairing: undefined });
  expect(choose(undefined, "#v=2&r=short")).toEqual({ pairing: "bad" });
  expect(choose(undefined, link("b")).pairing).toMatchObject({ r: "b".repeat(22), name: "N".repeat(40) });
  expect(choose(mine, "#lane/p/l")).toEqual({ pairing: mine });
  expect(choose(mine, "#v=2&r=short")).toEqual({ pairing: mine });
  expect(choose(mine, link("a"))).toEqual({ pairing: mine });
  const other = choose(mine, link("b"));
  expect(other.pairing).toBe(mine);
  expect(other.instead).toMatchObject({ r: "b".repeat(22) });
  // One that was redeemed and never confirmed is not worth asking about.
  expect(choose({ ...mine, confirmed: false }, link("b")).pairing).toMatchObject({ r: "b".repeat(22) });
});

test("a link to the computer's own page carries six digits and pairs with that computer", () => {
  const direct = parse("#v=1&c=482913&n=Studio%20Mac");
  expect(direct).toEqual({ direct: true, r: "", k: "", secret: "482913", name: "Studio Mac" });
  for (const broken of ["#v=1&c=48291", "#v=1&c=abcdef", "#v=1"]) expect(parse(broken)).toBeUndefined();
  // It replaces whatever was kept without asking: what is kept belongs to this address alone.
  const kept = { direct: true, r: "", k: "", name: "Studio Mac", token: "t", confirmed: true };
  expect(choose(kept, "#v=1&c=482913&n=Studio%20Mac").pairing).toMatchObject({ secret: "482913" });
  const items = new Map<string, string>();
  const storage = { getItem: (k: string) => items.get(k) ?? null, setItem: (k: string, v: string) => void items.set(k, v), removeItem: (k: string) => void items.delete(k) } as unknown as Storage;
  save(storage, kept);
  expect(load(storage)).toEqual(kept);
});

test("in the app a whole link says where the computer is, and only an Oya relay or this network will do", () => {
  const code = "#v=1&c=482913&n=Studio%20Mac";
  expect(parseLink(`http://192.168.1.4:7787/pair${code}`)).toMatchObject({ direct: true, address: "192.168.1.4:7787", secret: "482913" });
  expect(parseLink(`http://100.104.63.45:7787/pair${code}`)?.address).toBe("100.104.63.45:7787");
  for (const away of [`http://8.8.8.8:7787/pair${code}`, `http://evil.example:7787/pair${code}`, `https://192.168.1.4:7787/pair${code}`, `http://192.168.1.4:7787/other${code}`]) expect(parseLink(away), away).toBeUndefined();
  const relayed = `#v=2&r=${"r".repeat(22)}&k=${"k".repeat(43)}&s=${"0f".repeat(16)}&n=Mac`;
  expect(parseLink(`https://relay.oyabrowser.com/pair${relayed}`)).toMatchObject({ relay: "relay.oyabrowser.com", r: "r".repeat(22) });
  expect(parseLink(`https://relay.example/pair${relayed}`)).toBeUndefined();
  expect(parseLink(`http://relay.oyabrowser.com/pair${relayed}`)).toBeUndefined();
  expect(parseLink("not a link")).toBeUndefined();
});

// Every agent's lane is drawn from the same ops, so the page has no reason to know one by name.
// A check on the agent here is the parity bug the desktop already paid for once.
test("the page names no agent", () => {
  const src = join(import.meta.dirname, "..", "src");
  for (const file of readdirSync(src)) {
    const code = readFileSync(join(src, file), "utf8");
    expect(code, file).not.toMatch(/claude|codex|antigravity|\bagy\b|opencode/i);
  }
});
