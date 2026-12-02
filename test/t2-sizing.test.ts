import { describe, expect, it } from "vitest";
import { grossProceeds } from "../src/book.js";
import type { PriceLevel } from "../src/types.js";
import { Harness, T0, TICKER, reasons } from "./helpers.js";

/** Arm, set the book, cross. Returns the crossing's result. */
function crossWithBook(h: Harness, yesBids?: PriceLevel[], noBids?: PriceLevel[]) {
  h.trade(79, { at: T0 });
  h.book(yesBids, noBids, { at: T0 + 500, id: "entry-book" });
  return h.trade(80, { at: T0 + 1000 });
}

describe("T2 fee-inclusive sizing and selling depth", () => {
  it("D=$500, free cash $500, book YES 79x10 / NO 20x10 -> qty 6, reservation 486, entry book stored", () => {
    const h = new Harness({ openingCashDCents: 50_000, cashCents: 50_000 });
    const r = crossWithBook(h);

    // 1% of D = 500 cents; each contract costs at most 80 + 1 fee = 81; floor(500/81) = 6.
    expect(r.commands).toEqual([
      expect.objectContaining({ kind: "BUY_IOC", orderId: "order-1", qty: 6, limitCents: 80 }),
    ]);
    expect(h.state.reservations["order-1"]).toEqual({
      orderId: "order-1",
      ticker: TICKER,
      gameId: "GAME-1",
      originalMaxDebitCents: 486,
      remainingCents: 486,
      holdsEntrySlot: true,
    });
    // The reservation encumbers cash; it does not debit it.
    expect(h.state.day.cashCents).toBe(50_000);
    expect(h.state.day.grossBuySpendCents).toBe(0);

    expect(r.trace[1]).toMatchObject({
      reason: "BUY_SENT",
      detail: {
        qty: 6,
        binding: "maxBuyDebit",
        maxQty_maxBuyDebit: 6,
        maxQty_freeCash: 617,
        maxQty_askQty: 10,
        depth: 10,
        askCents: 80,
        reservedCents: 486,
      },
    });

    // The original pre-submission book is the reference: B_entry(6) = 6 * 79 = 474.
    const entryBook = h.state.orders["order-1"]?.entryBook;
    expect(entryBook).toMatchObject({ eventId: "entry-book", yesBids: [[79, 10]], noBids: [[20, 10]] });
    expect(grossProceeds(entryBook!.yesBids, 6)).toBe(474);

    // A newer book replaces the latest book but not the stored entry reference.
    h.book([[60, 1]], [[30, 1]], { at: T0 + 1500 });
    expect(h.state.books[TICKER]?.yesBids).toEqual([[60, 1]]);
    expect(h.state.orders["order-1"]?.entryBook?.yesBids).toEqual([[79, 10]]);
  });

  it("skips when qualifying YES depth is absent", () => {
    const h = new Harness();
    const r = crossWithBook(h, [], [[20, 10]]);
    expect(r.commands).toEqual([]);
    expect(r.trace[1]).toMatchObject({ kind: "SKIP", reason: "INSUFFICIENT_SELL_DEPTH", detail: { qty: 6, depth: 0 } });
    expect(h.state.reservations).toEqual({});
    expect(h.state.orders).toEqual({});
  });

  it("skips (does not resize) when qualifying YES depth is below the planned quantity", () => {
    const h = new Harness();
    const r = crossWithBook(h, [[79, 5]], [[20, 10]]);
    expect(r.commands).toEqual([]);
    expect(r.trace[1]).toMatchObject({ reason: "INSUFFICIENT_SELL_DEPTH", detail: { qty: 6, depth: 5 } });
  });

  it("bids below max(1, best - 2) do not count as qualifying depth", () => {
    const h = new Harness();
    // Best 79 -> floor 77. Only 3 qualify; the 76 bid is ignored even though it is large.
    const r = crossWithBook(
      h,
      [
        [79, 3],
        [76, 50],
      ],
      [[20, 10]],
    );
    expect(r.trace[1]).toMatchObject({ reason: "INSUFFICIENT_SELL_DEPTH", detail: { depth: 3 } });
  });

  it("a deposit increases cash and F but not frozen D or the 500 per-buy allocation", () => {
    const h = new Harness();
    const dep = h.send({ kind: "EXTERNAL_FLOW", id: "dep-1", amountCents: 10_000, atMs: T0 }, T0);
    expect(reasons(dep)).toEqual(["EXTERNAL_FLOW_APPLIED"]);
    expect(h.state.day).toMatchObject({ openingCashDCents: 50_000, cashCents: 60_000, externalFlowsCents: 10_000 });

    const r = crossWithBook(h);
    expect(r.commands).toMatchObject([{ qty: 6 }]);
    expect(h.state.reservations["order-1"]?.originalMaxDebitCents).toBe(486);
    expect(r.trace[1]).toMatchObject({ detail: { binding: "maxBuyDebit", maxQty_maxBuyDebit: 6 } });
  });

  it("a sale does not restore D, the 500 per-buy allocation, gross daily spend or the buy count", async () => {
    const h = new Harness();
    await h.openPosition("MKT-A", T0);
    h.exchange.script("order-2", [
      { type: "FILL", qty: 6, priceCents: 76 },
      { type: "TERMINAL", filledQty: 6 },
    ]);
    h.clock.set(T0 + 1_000);
    await h.engine.submit(h.makeBook([[78, 10]], undefined, { at: T0 + 1_000 }));
    await h.deliver();
    expect(h.state.positions[TICKER]?.qty).toBe(0);
    // Cash went back up by the sale (456 - 6), but nothing else did.
    expect(h.state.day).toMatchObject({
      openingCashDCents: 50_000,
      cashCents: 49_514 + 450,
      grossBuySpendCents: 486,
      filledBuysToday: 1,
    });

    const next = await h.enter("MKT-B", T0 + 2_000);
    expect(next.commands).toMatchObject([{ qty: 6 }]);
    // Daily spend left is D - 486 (the sale did not give any back): floor(49,514 / 81) = 611.
    expect(next.trace[1]).toMatchObject({ detail: { binding: "maxBuyDebit", maxQty_maxBuyDebit: 6, maxQty_dailySpend: 611 } });
  });
  it("fills and fee reconciliation never increase frozen D or the 500 per-buy allocation", async () => {
    const h = new Harness();
    // Filled at 79 with a 3-cent fee instead of the reserved 80 + 6: debit 477, 9 released.
    h.exchange.script("order-1", [
      { type: "FILL", qty: 6, priceCents: 79, feeCents: 3 },
      { type: "TERMINAL", filledQty: 6 },
    ]);
    await h.enter("MKT-A", T0);
    expect(await h.deliver()).toEqual([["FILL_APPLIED"], ["ORDER_TERMINAL", "RESERVATION_RELEASED"]]);
    expect(h.state.trace.find((t) => t.reason === "RESERVATION_RELEASED")?.detail).toMatchObject({ releasedCents: 9 });
    expect(h.state.day).toMatchObject({
      openingCashDCents: 50_000,
      cashCents: 50_000 - 477,
      grossBuySpendCents: 477,
      filledBuysToday: 1,
    });

    // The next entry is still sized from the frozen D: 1% of 50,000 = 500 -> 6 contracts.
    // (A fresh valuation is needed while MKT-A is held, or the entry is blocked by DATA_HALT.)
    h.value(474, T0 + 999);
    const next = await h.enter("MKT-B", T0 + 1_000, "GAME-2");
    expect(next.commands).toMatchObject([{ qty: 6 }]);
    expect(next.trace[1]).toMatchObject({ detail: { binding: "maxBuyDebit", maxQty_maxBuyDebit: 6, reservedCents: 486 } });
    expect(h.state.day.openingCashDCents).toBe(50_000);
  });
});

describe("sizing: each limit can bind", () => {
  it("free cash: cash 300 -> 3 contracts (243)", () => {
    const h = new Harness({ cashCents: 300 });
    const r = crossWithBook(h);
    expect(r.commands).toMatchObject([{ qty: 3 }]);
    expect(r.trace[1]).toMatchObject({ detail: { binding: "freeCash", reservedCents: 243 } });
  });

  it("remaining daily spend: D - gross spend - reservations", () => {
    const h = new Harness();
    h.state.day.grossBuySpendCents = 49_800; // 200 left -> 2 contracts
    const r = crossWithBook(h);
    expect(r.trace[1]).toMatchObject({ detail: { qty: 2, binding: "dailySpend" } });
  });

  it("YES ask quantity at or below 80", () => {
    const h = new Harness();
    const r = crossWithBook(h, [[79, 10]], [
      [20, 2],
      [19, 50], // ask 81: above the cap, not counted
    ]);
    expect(r.trace[1]).toMatchObject({ detail: { qty: 2, binding: "askQty", maxQty_askQty: 2 } });
  });

  it("less than one contract -> SIZE_ZERO skip", () => {
    const h = new Harness({ cashCents: 80 });
    const r = crossWithBook(h);
    expect(r.commands).toEqual([]);
    expect(r.trace[1]).toMatchObject({ kind: "SKIP", reason: "SIZE_ZERO", detail: { qty: 0, binding: "freeCash" } });
  });
});
