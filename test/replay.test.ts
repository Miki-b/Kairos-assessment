import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { main } from "../src/replay.js";
import { parseFixture } from "../src/replay/fixture.js";
import { runFixture } from "../src/replay/runner.js";
import type { EngineState } from "../src/types.js";

const tempDir = () => mkdtemp(join(tmpdir(), "kairos-replay-"));

async function replay(name: string) {
  const fixture = parseFixture(JSON.parse(await readFile(`fixtures/${name}.json`, "utf8")));
  return runFixture(fixture, join(await tempDir(), "state.json"));
}

/** True if `expected` appears in `actual` in order (other entries may sit between). */
function inOrder(actual: string[], expected: string[]): boolean {
  let i = 0;
  for (const a of actual) if (a === expected[i]) i++;
  return i === expected.length;
}

const reasonsOf = (state: EngineState) => state.trace.map((t) => t.reason);

describe("replay: demo-day", () => {
  it("ends with the expected ledger, positions and mode", async () => {
    const { state } = await replay("demo-day");
    expect(state).toMatchObject({ mode: "LIVE", riskHalted: false, needsResume: false });
    expect(Object.keys(state.pastDays)).toEqual(["2026-11-30"]);
    expect(state.pastDays["2026-11-30"]).toMatchObject({ filledBuysToday: 2, grossBuySpendCents: 486, cashCents: 49_818 });
    expect(state.day).toMatchObject({
      localDay: "2026-12-01",
      openingCashDCents: 49_818,
      openingEquityE0Cents: 49_976,
      baselineVerified: true,
      cashCents: 49_332,
      filledBuysToday: 1,
      grossBuySpendCents: 486,
      liquidationValueCents: 632,
    });
    expect(state.reservations).toEqual({});
    expect(state.positions["GAME1-HOME"]).toMatchObject({ qty: 0, realizedPnlCents: -20 });
    expect(state.positions["GAME3-HOME"]).toMatchObject({ qty: 2, costCents: 160, feesCents: 2 });
    expect(state.positions["GAME2-HOME"]).toMatchObject({ qty: 6, costCents: 480, feesCents: 6 });
    // The UNKNOWN order was never resent: exactly one BUY for order-4 in the whole trace.
    expect(state.trace.filter((t) => t.command?.kind === "BUY_IOC" && t.command.orderId === "order-4")).toHaveLength(1);
  });

  it("tells the story in order", async () => {
    const { state } = await replay("demo-day");
    const story = [
      "MODE_CHANGED", // START
      "ARMED",
      "CROSSING",
      "BUY_SENT",
      "FILL_APPLIED",
      "RESERVATION_RELEASED", // partial buy: 162 released
      "VALUATION_APPLIED",
      "EXIT_TRIGGERED",
      "SELL_SENT", // at bid - 2
      "EXIT_RETRY_WAIT",
      "SELL_SENT", // retry after 2 s
      "POSITION_CLOSED",
      "ASK_ABOVE_CAP", // skipped signal
      "IN_COOLDOWN",
      "ORDER_UNKNOWN",
      "MODE_CHANGED", // PAUSE
      "CANCEL_SENT",
      "RECOVERED",
      "RESERVATION_RELEASED", // UNKNOWN reconciled
      "DUPLICATE_FILL",
      "RESUMED",
      "DAY_ROLLOVER",
      "DATA_HALT",
      "VALUATION_APPLIED",
      "BUY_SENT",
    ];
    expect(inOrder(reasonsOf(state), story), reasonsOf(state).join(" ")).toBe(true);
  });
});

describe("replay: loss-halt", () => {
  it("ends halted in EXIT_ONLY, with the halt surviving deposit, bounce, restart and RESUME", async () => {
    const { state } = await replay("loss-halt");
    // RESUME is refused while halted, so the post-restart needsResume stays set (exits do not need it).
    expect(state).toMatchObject({ mode: "EXIT_ONLY", riskHalted: true, riskHaltedDay: "2026-11-30", needsResume: true });
    expect(state.day).toMatchObject({ cashCents: 50_000, externalFlowsCents: 10_000, liquidationValueCents: 9_000 });
    expect(state.reservations).toEqual({});
    expect(state.trace.find((t) => t.reason === "LOSS_HALT")?.detail).toEqual({
      loss: 2_500,
      E0: 50_000,
      F: 0,
      C: 40_000,
      L: 7_500,
      thresholdCents: 2_500,
      mode: "LIVE",
      localDay: "2026-11-30",
    });
    const story = [
      "VALUATION_APPLIED", // L = 76: no halt
      "BUY_SENT",
      "LOSS_HALT", // L = 75
      "MODE_CHANGED",
      "CANCEL_SENT",
      "RESERVATION_RELEASED",
      "EXTERNAL_FLOW_APPLIED",
      "RECOVERED",
      "MODE_TRANSITION_REJECTED", // RESUME while halted
      "RISK_HALT_CLEAR_REJECTED", // same local day
      "MODE_NOT_LIVE", // final crossing blocked
    ];
    expect(inOrder(reasonsOf(state), story), reasonsOf(state).join(" ")).toBe(true);
    expect(reasonsOf(state).filter((r) => r === "LOSS_HALT")).toHaveLength(1);
  });
});

describe("replay CLI", () => {
  it("is deterministic: the same fixture gives byte-identical outputs", async () => {
    const [a, b] = [await tempDir(), await tempDir()];
    await main(["fixtures/demo-day.json", "--out", a]);
    await main(["fixtures/demo-day.json", "--out", b]);
    for (const file of ["snapshot.json", "trace.jsonl", "state.json"]) {
      const [x, y] = [await readFile(join(a, file)), await readFile(join(b, file))];
      expect(x.equals(y), file).toBe(true);
    }
    const snapshot = JSON.parse(await readFile(join(a, "snapshot.json"), "utf8"));
    expect(snapshot).toMatchObject({ fixture: "demo-day", mode: "LIVE", entryBlockers: [], day: { filledBuys: 1, maxFilledBuys: 100 } });
    expect(snapshot.tickers["GAME3-HOME"].position).toMatchObject({ qty: 2, bEntryCents: 158 });
    const lines = (await readFile(join(a, "trace.jsonl"), "utf8")).trim().split("\n");
    expect(lines).toHaveLength(snapshot.trace.length);
    expect(JSON.parse(lines[0]!)).toMatchObject({ n: 0, decision: "STATE", reason: "MODE_CHANGED" });
  });

  it("rejects malformed fixtures with a step number", () => {
    expect(() => parseFixture({ name: "x", steps: [{ at: 0, type: "NOPE" }] })).toThrow(/step 0: unknown type/);
    expect(() =>
      parseFixture({ name: "x", steps: [{ at: 10, type: "PAUSE" }, { at: 5, type: "PAUSE" }] }),
    ).toThrow(/step 1: time goes backwards/);
  });
});
