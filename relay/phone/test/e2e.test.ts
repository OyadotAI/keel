// The page's own code against a real gateway through the real relay Worker. Run by
// `make relay-e2e` (`crates/keel/tests/relay.rs`, `the_page_pairs_through_the_real_relay`),
// which starts both, hands this the pairing link, and plays the person at the computer.
import { writeFileSync } from "node:fs";
import { expect, test } from "vitest";
import { start } from "../src/controller";
import { parse } from "../src/link";
import type { Socket } from "../src/session";

const link = process.env.KEEL_E2E_LINK;
const codeFile = process.env.KEEL_E2E_CODE_FILE;
const PATIENCE_MS = 20_000;
const TICK_MS = 50;

test.skipIf(!link || !codeFile)("the page pairs with a real computer and lists its projects", async () => {
  const [relay, fragment] = link!.split("#");
  const app = start(parse(fragment), {
    dial: (r) => new WebSocket(`${relay}/d/${r}`) as unknown as Socket,
    keep: () => undefined,
    deviceName: "End-to-end phone",
  });
  const state = () => app.store.get();
  const until = async (what: string, check: () => unknown) => {
    for (let waited = 0; !check(); waited += TICK_MS) {
      if (waited > PATIENCE_MS) throw new Error(`never ${what}: ${JSON.stringify(state())}`);
      await new Promise((resolve) => setTimeout(resolve, TICK_MS));
    }
  };
  await until("waiting for confirmation", () => state().pair.kind === "waiting");
  // The computer's screen must show these same six digits before anyone confirms.
  writeFileSync(codeFile!, (state().pair as { code: string }).code);
  await until("confirmed", () => state().pair.kind === "paired" && state().projects);
  expect(state().projects!.map((p) => p.name)).toEqual(["storefront"]);
  app.close();
}, PATIENCE_MS * 2);
