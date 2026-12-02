// Scenario 1's own acceptance tests (Scenario 1, sections 5-6). Where the assessment brief sets the
// figures, they win: Scenario 1's examples imply E0/D = $1,000 (a $10 1% buy, a $50 loss trigger,
// a $200 exposure cap), while the brief's page-2 profile is $500. Those tests are scaled by 1/2
// and say so in their names. Mock prices are whole cents with an 81-cent worst case per contract,
// so "$10 order" becomes the brief's 6 x 81 = $4.86 order, and so on.

import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { PROFILE, limitsFor } from "../src/config.js";
import { loadState, saveState } from "../src/persistence.js";
import { exposureCents, openReservationsCents, pendingEntrySlots } from "../src/sizing.js";
import { daySummary, entryBlockers } from "../src/status.js";
import type { FillEvent, OperatorActionKind, OrderOutcomeEvent } from "../src/types.js";
import { lossTerms } from "../src/valuation.js";
import { Harness, T0, reasons } from "./helpers.js";

const M = Date.UTC(2026, 11, 1); // local midnight (UTC) between DAY1 and DAY2
const DAY1 = "2026-11-30";
const DAY2 = "2026-12-01";

let n = 0;
const op = (h: Harness, action: OperatorActionKind) =>
  h.engine.submit({ kind: "OPERATOR", id: `op-${++n}`, action, atMs: h.clock.now() });

const fill = (fillId: string, qty: number, executedAtMs: number, receivedAtMs = executedAtMs): FillEvent => ({
  kind: "FILL",
  fillId,
  orderId: "order-1",
  side: "BUY",
  qty,
  priceCents: 80,
  feeCents: qty,
  executedAtMs,
  receivedAtMs,
});
const terminal = (id: string, filledQty: number, at: number): OrderOutcomeEvent => ({
  kind: "ORDER_OUTCOME",
  id,
  orderId: "order-1",
  status: "TERMINAL",
  filledQty,
  receivedAtMs: at,
});
const submitAt = (h: Harness, at: number, e: Parameters<Harness["engine"]["submit"]>[0]) => {
  h.clock.set(at);
  return h.engine.submit(e);
};
const ledgerView = (h: Harness) => JSON.stringify([h.state.day, h.state.pastDays, h.state.reservations, h.state.positions]);

describe("Scenario 1 midnight spending test (scaled 1/2: $10 order -> $4.86, $4 prior-day fill -> $1.62)", () => {
  /**
   * order-1: 6 x IOC at 80 (reservation 486) sent at 23:59:59.500. Its first fill (2 @ 80 + 2 fee =
   * 162) executes at 23:59:59.800 and is either reported at once ("known") or only after the
   * rollover ("delayed receipt").
   */
  async function priorDayFill(receipt: "known" | "delayed") {
    const h = new Harness();
    await h.enter("MKT-A", M - 501);
    const prior = fill("prior-fill", 2, M - 200, receipt === "known" ? M - 200 : M + 400);
    if (receipt === "known") {
      await submitAt(h, M - 200, prior);
      h.value(158, M - 100); // valid midnight valuation of the 2 held contracts
      h.book(undefined, undefined, { ticker: "MKT-Z", at: M + 100 }); // rollover
    } else {
      h.book(undefined, undefined, { ticker: "MKT-Z", at: M + 100 }); // rollover before the report
      expect(reasons(await submitAt(h, M + 400, prior))).toEqual(["LATE_FILL_DATED", "FILL_APPLIED"]);
    }
    // Same result either way: the fill is dated to day 1 by its execution time.
    expect(h.state.day).toMatchObject({ localDay: DAY2, openingCashDCents: 49_514, cashCents: 49_838, grossBuySpendCents: 0, filledBuysToday: 0 });
    expect(h.state.pastDays[DAY1]).toMatchObject({ grossBuySpendCents: 162, filledBuysToday: 1 });
    expect(h.state.reservations["order-1"]).toMatchObject({ originalMaxDebitCents: 486, remainingCents: 324, holdsEntrySlot: false });
    expect(pendingEntrySlots(h.state)).toBe(0);
    // D = C - reservations at midnight = 49,514 (= 49,838 - 324 if known, = 50,000 - 486 if not yet reported).
    expect(limitsFor(h.state.day.openingCashDCents, h.state.day.openingEquityE0Cents).maxBuyDebitCents).toBe(495);
    return { h, prior };
  }

  for (const receipt of ["known", "delayed"] as const) {
    it(`Branch A (${receipt} receipt): the $3.24 remainder fills after midnight -> today's debits 324, count stays on day 1`, async () => {
      const { h, prior } = await priorDayFill(receipt);
      const remainder = fill("remainder-fill", 4, M + 600);
      const done = terminal("terminal-a", 6, M + 700);
      await submitAt(h, M + 600, remainder);
      await submitAt(h, M + 700, done);
      expect(h.state.day).toMatchObject({ cashCents: 49_514, grossBuySpendCents: 324, filledBuysToday: 0, openingCashDCents: 49_514 });
      expect(h.state.pastDays[DAY1]).toMatchObject({ grossBuySpendCents: 162, filledBuysToday: 1 });
      // Budget load today = gross debits + active reservations = 324 + 0 (not 324 + 324).
      expect(h.state.day.grossBuySpendCents + openReservationsCents(h.state)).toBe(324);
      expect(h.state.reservations).toEqual({});
      expect(h.state.positions["MKT-A"]).toMatchObject({ qty: 6, costCents: 480, feesCents: 6 });

      // Replayed reports change nothing.
      const before = ledgerView(h);
      expect(reasons(await submitAt(h, M + 800, prior))).toEqual(["DUPLICATE_FILL"]);
      expect(reasons(await submitAt(h, M + 800, remainder))).toEqual(["DUPLICATE_FILL"]);
      expect(reasons(await submitAt(h, M + 800, done))).toEqual(["DUPLICATE_EVENT"]);
      expect(ledgerView(h)).toBe(before);
    });

    it(`Branch B (${receipt} receipt): the remainder is cancelled -> C stays 49,838, today's debits 0, D and the 4.95 maximum unchanged`, async () => {
      const { h } = await priorDayFill(receipt);
      const cancelled = terminal("terminal-b", 2, M + 600);
      await submitAt(h, M + 600, cancelled);
      expect(h.state.day).toMatchObject({ cashCents: 49_838, grossBuySpendCents: 0, filledBuysToday: 0, openingCashDCents: 49_514 });
      expect(h.state.reservations).toEqual({});
      expect(h.state.trace.filter((t) => t.reason === "RESERVATION_RELEASED").map((t) => t.detail?.releasedCents)).toEqual([324]);
      // Confirmed owned exposure stays (2 contracts at 80 + 2 fee).
      expect(exposureCents(h.state)).toBe(162);
      const before = ledgerView(h);
      expect(reasons(await submitAt(h, M + 700, cancelled))).toEqual(["DUPLICATE_EVENT"]);
      expect(ledgerView(h)).toBe(before);
    });
  }
});

describe("Scenario 1 rollover entry-slot test", () => {
  /** order-1 sent at 23:59:59.500, nothing heard before midnight: one provisional day-2 slot. */
  async function unknownFirstFillDate() {
    const h = new Harness();
    await h.enter("MKT-A", M - 501);
    h.book(undefined, undefined, { ticker: "MKT-Z", at: M + 100 }); // rollover (flat: L = 0 exact)
    expect(h.state.trace.find((t) => t.reason === "DAY_ROLLOVER")?.detail).toMatchObject({
      carriedPendingSlots: 1,
      carriedReservationsCents: 486,
      D: 50_000 - 486,
    });
    expect(pendingEntrySlots(h.state)).toBe(1);
    return h;
  }

  it("a verified prior-day first fill removes the provisional slot and counts only on day 1", async () => {
    const h = await unknownFirstFillDate();
    expect(reasons(await submitAt(h, M + 400, fill("f1", 2, M - 50, M + 400)))).toEqual(["LATE_FILL_DATED", "FILL_APPLIED"]);
    expect(h.state.pastDays[DAY1]?.filledBuysToday).toBe(1);
    expect(h.state.day.filledBuysToday).toBe(0);
    expect(pendingEntrySlots(h.state)).toBe(0);
  });

  it("a current-day first fill converts it to one day-2 count", async () => {
    const h = await unknownFirstFillDate();
    await submitAt(h, M + 400, fill("f1", 2, M + 400));
    expect(h.state.pastDays[DAY1]?.filledBuysToday).toBe(0);
    expect(h.state.day.filledBuysToday).toBe(1);
    expect(pendingEntrySlots(h.state)).toBe(0);
  });

  it("a whole-order terminal zero fill releases it without a count", async () => {
    const h = await unknownFirstFillDate();
    await submitAt(h, M + 400, terminal("t0", 0, M + 400));
    expect(pendingEntrySlots(h.state)).toBe(0);
    expect(h.state.reservations).toEqual({});
    expect([h.state.pastDays[DAY1]?.filledBuysToday, h.state.day.filledBuysToday]).toEqual([0, 0]);
  });

  it("a later-arriving earlier fill moves the count to its (earliest) execution date", async () => {
    const h = await unknownFirstFillDate();
    await submitAt(h, M + 400, fill("f-late-day2", 2, M + 300));
    expect(h.state.day.filledBuysToday).toBe(1);
    const r = await submitAt(h, M + 500, fill("f-early-day1", 1, M - 50, M + 500));
    expect(reasons(r)).toEqual(["LATE_FILL_DATED", "BUY_COUNT_REDATED", "FILL_APPLIED"]);
    expect([h.state.pastDays[DAY1]?.filledBuysToday, h.state.day.filledBuysToday]).toEqual([1, 0]);
    expect([h.state.pastDays[DAY1]?.grossBuySpendCents, h.state.day.grossBuySpendCents]).toEqual([81, 162]);
  });

  it("a prior-day partial fill with an unfilled remainder keeps cash/exposure reservations but no day-2 slot", async () => {
    const h = new Harness();
    await h.enter("MKT-A", M - 501);
    await submitAt(h, M - 200, fill("f1", 2, M - 200));
    h.value(158, M - 100);
    h.book(undefined, undefined, { ticker: "MKT-Z", at: M + 100 });
    expect(h.state.trace.find((t) => t.reason === "DAY_ROLLOVER")?.detail).toMatchObject({ carriedPendingSlots: 0, carriedReservationsCents: 324 });
    expect(pendingEntrySlots(h.state)).toBe(0);
    expect(exposureCents(h.state)).toBe(486);
  });
});

describe("Scenario 1 risk arithmetic test (scaled 1/2: E0 $500, C $400, L $75.50 / $75, $50 deposit)", () => {
  it("L = 75.50 gives a 24.50 loss and no breach; L = 75 gives 25.00 and latches", () => {
    const h = new Harness({ cashCents: 40_000 });
    expect(reasons(h.value(7_550, T0))).toEqual(["VALUATION_APPLIED"]);
    expect(lossTerms(h.state, T0, PROFILE)?.loss).toBe(2_450);
    expect(h.value(7_500, T0 + 1).trace[1]).toMatchObject({ reason: "LOSS_HALT", detail: { loss: 2_500, thresholdCents: 2_500 } });
  });

  it("a $50 allocated deposit (C 450) does not hide the loss: L = 75 still gives 25.00", () => {
    const h = new Harness({ cashCents: 40_000 });
    h.value(7_550, T0);
    h.send({ kind: "EXTERNAL_FLOW", id: "dep", amountCents: 5_000, atMs: T0 }, T0);
    expect(h.state.day).toMatchObject({ cashCents: 45_000, externalFlowsCents: 5_000 });
    expect(lossTerms(h.state, T0, PROFILE)?.loss).toBe(2_450);
    expect(h.value(7_500, T0 + 1).trace[1]).toMatchObject({ reason: "LOSS_HALT", detail: { loss: 2_500, F: 5_000, C: 45_000 } });
  });

  it("reservations and fees are counted once", async () => {
    const h = new Harness();
    await h.enter("MKT-A", T0); // 486 reserved, cash untouched
    h.value(0, T0 + 1);
    expect(lossTerms(h.state, T0 + 1, PROFILE)?.loss).toBe(0); // a reservation is not a loss
    h.exchange.respond("order-1", "BUY", [{ type: "FILL", qty: 6, priceCents: 80 }]);
    await h.deliver();
    h.value(474, T0 + 2); // 6 x 79 bid
    // Loss = 6 entry fees + 6 x (80 - 79) spread = 12; neither the fees nor the reservation twice.
    expect(lossTerms(h.state, T0 + 2, PROFILE)).toMatchObject({ loss: 12, C: 49_514, L: 474 });
  });
});

describe("Scenario 1 exposure boundary test (scaled 1/2: $200 cap -> $100)", () => {
  function crossWithOwned(ownedCents: number) {
    const h = new Harness();
    h.seedPosition("MKT-X", "GAME-2", 100, ownedCents - 100, 100);
    h.value(ownedCents, T0);
    h.trade(79, { at: T0 });
    h.book(undefined, undefined, { at: T0 });
    return { h, r: h.trade(80, { at: T0 + 1 }) };
  }

  it("$95.14 owned + a $4.86 reservation = exactly $100.00: allowed", () => {
    const { h, r } = crossWithOwned(9_514);
    expect(r.commands).toMatchObject([{ kind: "BUY_IOC", qty: 6 }]);
    expect(exposureCents(h.state)).toBe(10_000);
  });

  it("$95.15 owned: the 6-contract order ($100.01 projected) is never admitted", () => {
    const { h, r } = crossWithOwned(9_515);
    expect(r.commands).toMatchObject([{ kind: "BUY_IOC", qty: 5 }]); // sized down; Scenario 1 allows reducing quantity
    expect(r.trace[1]).toMatchObject({ detail: { binding: "totalExposure" } });
    expect(exposureCents(h.state)).toBe(9_920);
  });
});

describe("Scenario 1 entry arming resets", () => {
  it("restart resets arming; a running cooldown survives", async () => {
    const h = new Harness();
    h.trade(79, { ticker: "MKT-A", at: T0 }); // armed
    h.trade(79, { ticker: "MKT-B", at: T0 });
    h.book([[79, 10]], [[19, 10]], { ticker: "MKT-B", at: T0 });
    h.trade(80, { ticker: "MKT-B", at: T0 + 1 }); // ask 81 -> skip, cooldown until T0 + 60,001
    const file = join(await mkdtemp(join(tmpdir(), "kairos-")), "state.json");
    await saveState(h.state, file);
    h.restart(await loadState(file));
    expect(h.state.trace.at(-2)).toMatchObject({ reason: "ARM_RESET", detail: { cause: "RESTART", tickers: "MKT-A" } });
    expect(h.state.signals["MKT-A"]).toMatchObject({ armedUntilMs: null, lastTradePriceCents: null });
    expect(h.state.signals["MKT-B"]).toMatchObject({ consumed: true, cooldownUntilMs: T0 + 60_001 });

    await op(h, "RESUME");
    h.book(undefined, undefined, { ticker: "MKT-A", at: T0 + 1_000 });
    expect(h.trade(80, { ticker: "MKT-A", at: T0 + 1_000 }).commands).toEqual([]); // no arm after restart
    expect(reasons(h.trade(79, { ticker: "MKT-B", at: T0 + 2_000 }))).toEqual(["IN_COOLDOWN"]);
  });

  it("Pause and Stop reset arming; a repeated Pause is a no-op", async () => {
    const h = new Harness();
    h.trade(79, { at: T0 });
    const pause = await op(h, "PAUSE");
    expect(pause.trace.at(-1)).toMatchObject({ reason: "ARM_RESET", detail: { cause: "PAUSE" } });
    expect(reasons(await op(h, "PAUSE"))).toEqual(["MODE_UNCHANGED"]);

    const h2 = new Harness();
    h2.trade(79, { at: T0 });
    expect((await op(h2, "STOP")).trace.at(-1)).toMatchObject({ reason: "ARM_RESET", detail: { cause: "STOP" } });
  });
});

describe("Scenario 1 DATA_HALT instead of a zero valuation", () => {
  it("positions held without a valid valuation: entries blocked, loss not computed, exits continue", async () => {
    const h = new Harness();
    await h.openPosition("MKT-A", T0);
    expect(entryBlockers(h.state, T0 + 1)).toContain("DATA_HALT");
    expect(daySummary(h.state, T0 + 1).lossCents).toBeNull();

    const blocked = await h.enter("MKT-B", T0 + 1_000, "GAME-2");
    expect(blocked.trace[1]).toMatchObject({ kind: "SKIP", reason: "DATA_HALT" });

    // Even a huge apparent cash loss does not latch a halt from an invented L = 0.
    h.state.day.cashCents = 1_000;
    h.send({ kind: "EXTERNAL_FLOW", id: "zero", amountCents: 0, atMs: T0 + 1_100 }, T0 + 1_100);
    expect(h.state.riskHalted).toBe(false);

    // Exits with fresh data continue.
    expect(h.book([[78, 10]], undefined, { ticker: "MKT-A", at: T0 + 1_200 }).commands).toMatchObject([{ kind: "SELL_IOC" }]);
  });

  it("a stale valuation, or one older than the last fill, is DATA_HALT; a fresh one clears it", async () => {
    const h = new Harness();
    h.value(0, T0);
    await h.openPosition("MKT-A", T0); // fill at T0 + 1 makes the T0 valuation stale
    expect(entryBlockers(h.state, T0 + 1)).toContain("DATA_HALT");
    h.value(474, T0 + 10);
    expect(entryBlockers(h.state, T0 + 10)).not.toContain("DATA_HALT");
    expect(entryBlockers(h.state, T0 + 10 + 2_001)).toContain("DATA_HALT"); // older than 2 s
  });

  it("clearing DATA_HALT never clears RISK_HALTED", () => {
    const h = new Harness({ cashCents: 40_000 });
    h.value(7_500, T0); // halted
    h.seedPosition("MKT-X", "GAME-2", 1, 80, 1);
    expect(entryBlockers(h.state, T0 + 3_000)).toEqual(expect.arrayContaining(["RISK_HALTED", "DATA_HALT"]));
    h.value(7_600, T0 + 3_000);
    expect(entryBlockers(h.state, T0 + 3_000)).not.toContain("DATA_HALT");
    expect(h.state.riskHalted).toBe(true);
  });
});

describe("Scenario 1 loss-halt reset", () => {
  /** Halted on day 1 (E0 500, C 400, L 75), then optionally rolled into day 2 (flat: valid baseline). */
  function halted() {
    const h = new Harness({ cashCents: 40_000 });
    h.value(7_500, T0);
    expect(h.state).toMatchObject({ riskHalted: true, mode: "EXIT_ONLY" });
    return h;
  }
  const nextDay = (h: Harness) => h.book(undefined, undefined, { ticker: "MKT-Z", at: M + 1_000 });
  const clear = (h: Harness) => op(h, "CLEAR_RISK_HALT");
  const why = (r: Awaited<ReturnType<typeof clear>>) => r.trace[0]?.detail?.why;

  it("same local day: CLEAR_RISK_HALT, RESUME and START all fail with a reason", async () => {
    const h = halted();
    expect(why(await clear(h))).toBe("SAME_LOCAL_DAY");
    expect(why(await op(h, "RESUME"))).toBe("RISK_HALTED");
    const off = new Harness({ cashCents: 40_000, mode: "OFF" });
    off.value(7_500, T0);
    expect(why(await op(off, "START"))).toBe("RISK_HALTED");
    expect(h.state.riskHalted).toBe(true);
  });

  it("next day with every condition met: cleared; the incident stays in the trace; RESUME then re-enables entries", async () => {
    const h = halted();
    nextDay(h);
    const r = await clear(h);
    expect(r.trace).toMatchObject([{ reason: "RISK_HALT_CLEARED", detail: { haltedDay: DAY1, localDay: DAY2, loss: 0 } }]);
    expect(h.state).toMatchObject({ riskHalted: false, riskHaltedDay: null, mode: "EXIT_ONLY" });
    expect(h.state.trace.some((t) => t.reason === "LOSS_HALT")).toBe(true);
    await op(h, "RESUME");
    expect(h.state.mode).toBe("LIVE");
    expect((await h.enter("MKT-A", M + 70_000)).commands).toMatchObject([{ kind: "BUY_IOC" }]);
  });

  it("next day fails without a valid baseline", async () => {
    const h = halted();
    h.seedPosition("MKT-X", "GAME-2", 1, 80, 1); // held at midnight, no valuation
    nextDay(h);
    expect(why(await clear(h))).toBe("NO_VALID_BASELINE");
  });

  it("next day fails with an unresolved (UNKNOWN) order", async () => {
    const h = halted();
    nextDay(h);
    h.seedPendingBuy("order-x", "MKT-X", "GAME-2", 81);
    h.state.orders["order-x"]!.status = "UNKNOWN";
    expect(why(await clear(h))).toBe("UNRESOLVED_ORDERS");
  });

  it("next day fails under DATA_HALT, with the loss at the threshold, or with exposure above a cap", async () => {
    const data = halted();
    nextDay(data);
    data.seedPosition("MKT-X", "GAME-2", 1, 80, 1);
    expect(why(await clear(data))).toBe("DATA_HALT");

    const loss = halted();
    nextDay(loss); // E0 = 40,000 -> threshold 2,000
    loss.state.day.cashCents -= 2_000;
    expect(why(await clear(loss))).toBe("LOSS_AT_OR_ABOVE_THRESHOLD");

    const exposure = halted();
    nextDay(exposure); // total cap 20% of 40,000 = 8,000
    exposure.seedPosition("MKT-X", "GAME-2", 100, 7_901, 100); // 8,001 at cost
    exposure.value(8_001, M + 2_000);
    expect(why(await clear(exposure))).toBe("EXPOSURE_ABOVE_CAP");
  });
});

describe("Scenario 1 smaller rules", () => {
  it("the first blocked exit is EXIT_ALERT, EXIT_URGENT once after 30 s, deduplicated per exit intent", async () => {
    const h = new Harness();
    await h.openPosition("MKT-A", T0);
    const at = (ms: number) => reasons(h.book([], undefined, { at: T0 + ms }));
    expect(at(1_000)).toEqual(["EXIT_TRIGGERED", "EXIT_BLOCKED_NO_BID", "EXIT_ALERT"]);
    expect(at(20_000)).toEqual(["EXIT_BLOCKED_NO_BID"]);
    expect(at(31_000)).toEqual(["EXIT_BLOCKED_NO_BID", "EXIT_URGENT"]);
    expect(at(40_000)).toEqual(["EXIT_BLOCKED_NO_BID"]);
  });

  it("switching to DEMO is rejected while live positions or unresolved orders exist; allowed when flat", async () => {
    const h = new Harness();
    await h.openPosition("MKT-A", T0);
    expect((await op(h, "DEMO")).trace).toMatchObject([{ reason: "MODE_TRANSITION_REJECTED", detail: { why: "LIVE_POSITIONS_OR_ORDERS" } }]);
    expect(h.state.mode).toBe("LIVE");

    const flat = new Harness();
    await op(flat, "DEMO");
    expect(flat.state.mode).toBe("DEMO");
    expect(reasons(await op(flat, "PAUSE"))).toEqual(["MODE_TRANSITION_REJECTED"]);
    await op(flat, "START");
    expect(flat.state.mode).toBe("LIVE");
  });

  it("STOPPING becomes OFF only after reported fills are applied, not just a TERMINAL", async () => {
    const h = new Harness();
    await h.enter("MKT-A", T0);
    await op(h, "STOP");
    await submitAt(h, T0 + 10, terminal("t2", 2, T0 + 10)); // says 2 filled; none received yet
    expect(h.state.mode).toBe("STOPPING");
    await submitAt(h, T0 + 20, fill("f2", 2, T0 + 5, T0 + 20));
    expect(h.state.mode).toBe("OFF");
  });
});
