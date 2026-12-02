import { describe, expect, it } from "vitest";
import { Harness, reasons } from "./helpers.js";

/** Midnight UTC between day 1 (2026-11-30) and day 2 (2026-12-01). */
const M = Date.UTC(2026, 11, 1);
const DAY1 = "2026-11-30";
const DAY2 = "2026-12-01";
const DAY_MS = 86_400_000;

const rollover = (h: Harness) => h.state.trace.find((t) => t.reason === "DAY_ROLLOVER");

describe("local day rollover", () => {
  it("an event exactly at 00:00:00.000 belongs to the new day; 23:59:59.999 does not", () => {
    const h = new Harness();
    expect(reasons(h.book(undefined, undefined, { at: M - 1 }))).toEqual([]);
    expect(h.state.day.localDay).toBe(DAY1);
    expect(reasons(h.book(undefined, undefined, { at: M }))).toEqual(["DAY_ROLLOVER"]);
    expect(h.state.day.localDay).toBe(DAY2);
    expect(h.state.pastDays[DAY1]).toMatchObject({ localDay: DAY1 });
  });

  it("uses the configured IANA timezone (America/New_York: midnight is 05:00 UTC in December)", () => {
    const h = new Harness({ timezone: "America/New_York" });
    const nyMidnight = Date.UTC(2026, 11, 1, 5);
    h.book(undefined, undefined, { at: nyMidnight - 1 });
    expect(h.state.day.localDay).toBe(DAY1);
    h.book(undefined, undefined, { at: nyMidnight });
    expect(rollover(h)?.detail).toMatchObject({ oldDay: DAY1, newDay: DAY2, timezone: "America/New_York" });
  });

  it("an event dated beyond the engine clock does not open the next day early", async () => {
    const h = new Harness();
    h.clock.set(M - 1_000);
    await h.engine.submit({ kind: "VALUATION", id: "val-future", liquidationValueCents: 0, atMs: M + 5_000 });
    expect(h.state.day.localDay).toBe(DAY1);
    expect(h.state.pastDays).toEqual({});
  });

  it("flat at rollover: L = 0 is exact, E0 = D = cash, entries allowed without a valuation", async () => {
    const h = new Harness();
    h.book(undefined, undefined, { at: M + 1_000 });
    expect(rollover(h)?.detail).toMatchObject({ C: 50_000, D: 50_000, E0: 50_000, L: 0, baselineVerified: true });
    expect((await h.enter("MKT-A", M + 2_000)).commands).toMatchObject([{ kind: "BUY_IOC" }]);
  });

  it("positions held + a valid midnight valuation: baseline E0 = C + L; entries still need a fresh valuation", async () => {
    const h = new Harness();
    await h.openPosition("MKT-A", M - 5_000); // cash 49,514
    h.value(474, M - 500);
    h.book(undefined, undefined, { at: M + 1_000 }); // valuation 1.5 s old: valid
    expect(rollover(h)?.detail).toMatchObject({ C: 49_514, D: 49_514, E0: 49_514 + 474, L: 474, baselineVerified: true });

    // At M + 2_000 the midnight valuation is 2.5 s old: DATA_HALT until a fresh one arrives.
    expect((await h.enter("MKT-B", M + 2_000, "GAME-2")).trace[1]).toMatchObject({ reason: "DATA_HALT" });
    h.value(474, M + 70_000);
    expect((await h.enter("MKT-C", M + 70_000, "GAME-3")).commands).toMatchObject([{ kind: "BUY_IOC" }]);
  });

  it("positions held and no valid midnight valuation: NO_VALID_BASELINE for the whole day; a later valuation does not fix it; exits still work", async () => {
    const h = new Harness();
    await h.openPosition("MKT-A", M - 10_000);
    h.value(474, M - 9_000); // stale by midnight
    h.book(undefined, undefined, { at: M + 1_000 });
    expect(h.state.day).toMatchObject({ localDay: DAY2, baselineVerified: false });

    h.value(474, M + 1_500); // a later valuation never sets the baseline (Scenario 1: do not invent one)
    expect(h.state.day.baselineVerified).toBe(false);
    const blocked = await h.enter("MKT-B", M + 2_000, "GAME-2");
    expect(blocked.trace[1]).toMatchObject({ kind: "SKIP", reason: "NO_VALID_BASELINE", detail: { localDay: DAY2 } });

    // Protective management continues: the stop still triggers and sells.
    const exit = h.book([[78, 10]], undefined, { ticker: "MKT-A", at: M + 3_000 });
    expect(exit.commands).toMatchObject([{ kind: "SELL_IOC", ticker: "MKT-A", qty: 6 }]);

    // The next day, with a valid midnight baseline (flat after the sale), entries are allowed again.
    h.exchange.respond("order-2", "SELL", [
      { type: "FILL", qty: 6, priceCents: 76 },
      { type: "TERMINAL", filledQty: 6 },
    ]);
    await h.deliver();
    h.book(undefined, undefined, { ticker: "MKT-C", at: M + DAY_MS + 1_000 });
    expect(h.state.day).toMatchObject({ localDay: "2026-12-02", baselineVerified: true });
    expect((await h.enter("MKT-C", M + DAY_MS + 2_000, "GAME-3")).commands).toMatchObject([{ kind: "BUY_IOC" }]);
  });

  it("a risk halt set on day 1 is still set after rollover", async () => {
    const h = new Harness({ cashCents: 40_000 });
    h.value(7_500, M - 1_000);
    expect(h.state).toMatchObject({ riskHalted: true, riskHaltedDay: DAY1, mode: "EXIT_ONLY" });
    h.book(undefined, undefined, { at: M + 1_000 });
    expect(rollover(h)?.detail).toMatchObject({ D: 40_000, riskHalted: true });
    expect(h.state).toMatchObject({ riskHalted: true, mode: "EXIT_ONLY" });
  });

  it("entry arming resets at rollover; a running cooldown is kept", () => {
    const h = new Harness();
    h.trade(79, { ticker: "MKT-A", at: M - 30_000 }); // armed until M + 30 s
    // MKT-B: skipped crossing (ask 81) -> cooldown until M + 50 s
    h.trade(79, { ticker: "MKT-B", at: M - 10_001 });
    h.book([[79, 10]], [[19, 10]], { ticker: "MKT-B", at: M - 10_001 });
    h.trade(80, { ticker: "MKT-B", at: M - 10_000 });
    expect(h.state.signals["MKT-B"]?.cooldownUntilMs).toBe(M + 50_000);

    const r = h.book(undefined, undefined, { ticker: "MKT-A", at: M + 1_000 });
    expect(r.trace).toMatchObject([
      { reason: "DAY_ROLLOVER" },
      { reason: "ARM_RESET", detail: { cause: "DAY_ROLLOVER", tickers: "MKT-A" } },
    ]);
    // MKT-A was armed before midnight, but the crossing after it does not count (no arm, no previous price).
    expect(h.trade(80, { ticker: "MKT-A", at: M + 1_500 }).commands).toEqual([]);
    // MKT-B's cooldown survives the rollover.
    expect(reasons(h.trade(79, { ticker: "MKT-B", at: M + 2_000 }))).toEqual(["IN_COOLDOWN"]);
  });
});
