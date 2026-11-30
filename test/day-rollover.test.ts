import { describe, expect, it } from "vitest";
import { exposureCents, pendingEntrySlots } from "../src/sizing.js";
import type { FillEvent } from "../src/types.js";
import { Harness, reasons } from "./helpers.js";

/** Midnight UTC between day 1 (2026-11-30) and day 2 (2026-12-01). */
const M = Date.UTC(2026, 11, 1);
const DAY1 = "2026-11-30";
const DAY2 = "2026-12-01";

/** Order-1: 6 x IOC at 80, reservation 486, sent at 23:59:59.500 UTC. */
async function buyJustBeforeMidnight(h: Harness) {
  const r = await h.enter("MKT-A", M - 501); // arm + book at .499, crossing at .500
  expect(r.commands).toMatchObject([{ kind: "BUY_IOC", orderId: "order-1", qty: 6 }]);
  expect(h.state.reservations["order-1"]?.remainingCents).toBe(486);
}

/** Queue exchange responses for order-1 at clock time `at` and deliver them. */
async function respondAt(h: Harness, at: number, steps: Parameters<Harness["exchange"]["respond"]>[2]) {
  h.clock.set(at);
  h.exchange.respond("order-1", "BUY", steps);
  return h.deliver();
}

const rollover = (h: Harness) => h.state.trace.find((t) => t.reason === "DAY_ROLLOVER");
const releases = (h: Harness) => h.state.trace.filter((t) => t.reason === "RESERVATION_RELEASED");

describe("UTC day rollover", () => {
  it("a. 2 filled before midnight, 4 after: each day books its own fills; the count stays with day 1", async () => {
    const h = new Harness();
    await buyJustBeforeMidnight(h);

    // 23:59:59.800 — fill 2 @ 80 + 2 fee = 162.
    expect(await respondAt(h, M - 200, [{ type: "FILL", qty: 2, priceCents: 80 }])).toEqual([["FILL_APPLIED"]]);
    expect(h.state.day).toMatchObject({ dayUtc: DAY1, cashCents: 49_838, grossBuySpendCents: 162, filledBuysToday: 1 });
    expect(h.state.reservations["order-1"]).toMatchObject({ remainingCents: 324, holdsEntrySlot: false });

    // 23:59:59.900 — conservative L for the 2 held contracts (2 x 79).
    h.clock.set(M - 100);
    await h.engine.submit({ kind: "VALUATION", id: "val-1", liquidationValueCents: 158, atMs: M - 100 });

    // 00:00:00.300 — fill 4 @ 80 + 4 fee = 324. Day 1 is closed first, then the fill is booked to day 2.
    expect(await respondAt(h, M + 300, [{ type: "FILL", qty: 4, priceCents: 80 }])).toEqual([["DAY_ROLLOVER", "FILL_APPLIED"]]);
    expect(h.state.closedDays).toEqual([
      expect.objectContaining({ dayUtc: DAY1, openingCashDCents: 50_000, cashCents: 49_838, grossBuySpendCents: 162, filledBuysToday: 1 }),
    ]);
    expect(rollover(h)?.detail).toEqual({
      oldDay: DAY1,
      newDay: DAY2,
      oldFilledBuys: 1,
      oldGrossBuySpendCents: 162,
      D: 49_838, // cash at rollover; the 324 still reserved is inside it (reservations do not debit cash)
      E0: 49_996, // cash + L = 49,838 + 158
      L: 158,
      maxBuyDebitCents: 498, // floor(1% of 49,838)
      lossHaltCents: 2_499, // floor(5% of 49,996)
      totalExposureCapCents: 9_999,
      perGameExposureCapCents: 999,
      carriedReservationsCents: 324,
      carriedPendingSlots: 0, // the slot already converted to day 1's count
      freeCashCents: 49_514, // D - carried reservation
      dailySpendRemainingCents: 49_514, // D - 0 spent - carried reservation
      riskHalted: false,
      baselineVerified: false, // 2 contracts held: E0 is provisional until a day-2 valuation
    });
    expect(h.state.day).toMatchObject({
      dayUtc: DAY2,
      openingCashDCents: 49_838,
      openingEquityE0Cents: 49_996,
      cashCents: 49_514,
      grossBuySpendCents: 324,
      filledBuysToday: 0, // not this order's first fill
      carriedReservationsCents: 324,
    });
    expect(h.state.reservations["order-1"]?.remainingCents).toBe(0);

    // 00:00:00.400 — TERMINAL 6: nothing left to release; the reservation is released exactly once.
    expect(await respondAt(h, M + 400, [{ type: "TERMINAL", filledQty: 6 }])).toEqual([["ORDER_TERMINAL", "RESERVATION_RELEASED"]]);
    expect(releases(h)).toHaveLength(1);
    expect(releases(h)[0]!.detail).toMatchObject({ releasedCents: 0 });
    expect(h.state.reservations).toEqual({});
    expect(h.state.positions["MKT-A"]).toMatchObject({ qty: 6, costCents: 480, feesCents: 6 });
  });

  it("a (alternate). 2 filled before midnight, the remainder cancelled after: 324 released in day 2", async () => {
    const h = new Harness();
    await buyJustBeforeMidnight(h);
    await respondAt(h, M - 200, [{ type: "FILL", qty: 2, priceCents: 80 }]);
    expect(await respondAt(h, M + 300, [{ type: "TERMINAL", filledQty: 2 }])).toEqual([
      ["DAY_ROLLOVER", "ORDER_TERMINAL", "RESERVATION_RELEASED"],
    ]);
    expect(releases(h)[0]!.detail).toMatchObject({ releasedCents: 324 });
    expect(h.state.day).toMatchObject({ dayUtc: DAY2, openingCashDCents: 49_838, cashCents: 49_838, grossBuySpendCents: 0, filledBuysToday: 0 });
    expect(h.state.reservations).toEqual({});
  });

  it("b. no fill before midnight: the first fill after midnight counts in day 2 (the carried slot converts there)", async () => {
    const h = new Harness();
    await buyJustBeforeMidnight(h);
    expect(await respondAt(h, M + 300, [{ type: "FILL", qty: 4, priceCents: 80 }])).toEqual([["DAY_ROLLOVER", "FILL_APPLIED"]]);
    expect(h.state.closedDays[0]).toMatchObject({ dayUtc: DAY1, filledBuysToday: 0, grossBuySpendCents: 0, cashCents: 50_000 });
    expect(rollover(h)?.detail).toMatchObject({ D: 50_000, E0: 50_000, carriedReservationsCents: 486, carriedPendingSlots: 1, freeCashCents: 49_514 });
    expect(h.state.day).toMatchObject({ dayUtc: DAY2, filledBuysToday: 1, grossBuySpendCents: 324, cashCents: 49_676 });
    expect(h.state.reservations["order-1"]).toMatchObject({ remainingCents: 162, holdsEntrySlot: false });

    await respondAt(h, M + 400, [{ type: "TERMINAL", filledQty: 4 }]);
    expect(releases(h)).toHaveLength(1);
    expect(releases(h)[0]!.detail).toMatchObject({ releasedCents: 162 });
  });

  it("c. an UNKNOWN order across midnight keeps its full reservation and pending slot in day 2", async () => {
    const h = new Harness();
    h.exchange.script("order-1", [{ type: "UNKNOWN" }]);
    await buyJustBeforeMidnight(h);
    await h.deliver();
    expect(h.state.orders["order-1"]?.status).toBe("UNKNOWN");

    expect(reasons(h.book(undefined, undefined, { ticker: "MKT-B", at: M + 1_000 }))).toEqual(["DAY_ROLLOVER"]);
    expect(rollover(h)?.detail).toMatchObject({ D: 50_000, carriedReservationsCents: 486, carriedPendingSlots: 1, freeCashCents: 49_514 });
    expect(h.state.reservations["order-1"]).toMatchObject({ remainingCents: 486, holdsEntrySlot: true });
    expect(pendingEntrySlots(h.state)).toBe(1);
    expect(exposureCents(h.state)).toBe(486);

    // The carried slot counts in day 2's quota sum: at 99 filled, no new entry fits.
    h.state.day.filledBuysToday = 99;
    const next = await h.enter("MKT-C", M + 2_000, "GAME-2");
    expect(next.trace[1]).toMatchObject({ reason: "QUOTA_FULL", detail: { filledBuysToday: 99, pendingEntrySlots: 1 } });
  });

  it("d. a risk halt set on day 1 is still set after rollover", async () => {
    const h = new Harness({ cashCents: 40_000 });
    h.clock.set(M - 1_000);
    await h.engine.submit({ kind: "VALUATION", id: "val-1", liquidationValueCents: 7_500, atMs: M - 1_000 });
    expect(h.state).toMatchObject({ riskHalted: true, mode: "EXIT_ONLY" });

    h.book(undefined, undefined, { at: M + 1_000 });
    // Nothing held at midnight, so L = 0 exactly and E0 = cash.
    expect(rollover(h)?.detail).toMatchObject({ D: 40_000, E0: 40_000, L: 0, riskHalted: true, baselineVerified: true });
    expect(h.state).toMatchObject({ riskHalted: true, mode: "EXIT_ONLY" });
    expect((await h.enter("MKT-B", M + 2_000)).commands).toEqual([]);
  });

  it("e. an event exactly at 00:00:00.000 belongs to the new day; 23:59:59.999 does not", () => {
    const h = new Harness();
    expect(reasons(h.book(undefined, undefined, { at: M - 1 }))).toEqual([]);
    expect(h.state.day.dayUtc).toBe(DAY1);
    expect(reasons(h.book(undefined, undefined, { at: M }))).toEqual(["DAY_ROLLOVER"]);
    expect(h.state.day.dayUtc).toBe(DAY2);
  });

  it("a fill executed before midnight but received after the rollover is booked to the current day and flagged", async () => {
    const h = new Harness();
    await buyJustBeforeMidnight(h);
    h.book(undefined, undefined, { at: M + 100 }); // rollover happens first
    const late: FillEvent = {
      kind: "FILL",
      fillId: "late-1",
      orderId: "order-1",
      side: "BUY",
      qty: 6,
      priceCents: 80,
      feeCents: 6,
      executedAtMs: M - 50,
      receivedAtMs: M + 400,
    };
    h.clock.set(M + 400);
    const r = await h.engine.submit(late);
    expect(r.trace).toMatchObject([
      { reason: "FILL_FROM_PREVIOUS_DAY", detail: { executedDay: DAY1, bookedDay: DAY2 } },
      { reason: "FILL_APPLIED" },
    ]);
    expect(h.state.closedDays[0]).toMatchObject({ filledBuysToday: 0, grossBuySpendCents: 0 });
    expect(h.state.day).toMatchObject({ filledBuysToday: 1, grossBuySpendCents: 486 });
  });

  it("an event dated in the future (beyond the engine clock) does not open the next day early", async () => {
    const h = new Harness();
    h.clock.set(M - 1_000);
    await h.engine.submit({ kind: "VALUATION", id: "val-future", liquidationValueCents: 0, atMs: M + 5_000 });
    expect(h.state.day.dayUtc).toBe(DAY1);
    expect(h.state.closedDays).toEqual([]);
  });

  it("positions held at rollover: new entries wait for a day-2 valuation (NO_DAY_BASELINE), exits do not", async () => {
    const h = new Harness();
    await h.openPosition("MKT-A", M - 5_000); // 6 held, cash 49,514
    h.clock.set(M - 4_000);
    await h.engine.submit({ kind: "VALUATION", id: "val-d1", liquidationValueCents: 474, atMs: M - 4_000 });

    h.book(undefined, undefined, { at: M + 1_000 }); // rollover
    expect(h.state.day).toMatchObject({ dayUtc: DAY2, baselineVerified: false, openingCashDCents: 49_514 });

    const blocked = await h.enter("MKT-B", M + 2_000, "GAME-2");
    expect(blocked.commands).toEqual([]);
    expect(blocked.trace[1]).toMatchObject({ kind: "SKIP", reason: "NO_DAY_BASELINE", detail: { dayUtc: DAY2 } });

    // Exits are not blocked by the missing baseline.
    const exit = h.book([[78, 10]], undefined, { ticker: "MKT-A", at: M + 2_500 });
    expect(exit.commands).toMatchObject([{ kind: "SELL_IOC", ticker: "MKT-A" }]);

    // A deposit before the valuation must not distort the baseline: E0 = C - F + L.
    h.clock.set(M + 3_000);
    await h.engine.submit({ kind: "EXTERNAL_FLOW", id: "dep-d2", amountCents: 1_000, atMs: M + 3_000 });
    const val = await h.engine.submit({ kind: "VALUATION", id: "val-d2", liquidationValueCents: 468, atMs: M + 3_000 });
    expect(val.trace).toMatchObject([
      { reason: "VALUATION_APPLIED" },
      { reason: "DAY_BASELINE_SET", detail: { E0: 49_514 + 1_000 - 1_000 + 468, C: 50_514, F: 1_000, L: 468 } },
    ]);
    expect(h.state.day.baselineVerified).toBe(true);

    const ok = await h.enter("MKT-C", M + 70_000, "GAME-3");
    expect(ok.commands).toMatchObject([{ kind: "BUY_IOC", ticker: "MKT-C" }]);
  });

  it("flat at rollover: L = 0 is exact and no valuation is needed", async () => {
    const h = new Harness();
    h.book(undefined, undefined, { at: M + 1_000 });
    expect(h.state.day).toMatchObject({ dayUtc: DAY2, baselineVerified: true, liquidationValueCents: 0 });
    const r = await h.enter("MKT-A", M + 2_000);
    expect(r.commands).toMatchObject([{ kind: "BUY_IOC" }]);
  });
});
