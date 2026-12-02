import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadState, saveState } from "../src/persistence.js";
import { Harness, T0, TICKER, reasons } from "./helpers.js";

// Every test opens the same position first: 6 bought at 80 (fee 6) from the T2 book YES 79x10,
// so B_entry(6) = 6 x 79 = 474, cost 480, entry fees 6, cash 49,514. Clock is at T0 + 1.
async function opened() {
  const h = new Harness();
  await h.openPosition(TICKER, T0);
  expect(h.state.positions[TICKER]).toMatchObject({ qty: 6, costCents: 480, feesCents: 6, entryProceedsCents: 474 });
  expect(h.state.day.cashCents).toBe(49_514);
  return h;
}

const sells = (h: Harness) => h.exchange.sent.filter((c) => c.kind === "SELL_IOC");

describe("T3 fixed, latched exits", () => {
  it("B(q) equal to B_entry does not exit (79 x 6 = 474, and 80x3 + 78x3 = 474)", async () => {
    const h = await opened();
    expect(h.book([[79, 10]], undefined, { at: T0 + 1_000 }).trace).toEqual([]);
    const sameTotal = h.book(
      [
        [80, 3],
        [78, 3],
      ],
      undefined,
      { at: T0 + 1_100 },
    );
    expect(sameTotal.trace).toEqual([]);
    expect(h.state.positions[TICKER]?.exit.latched).toBe(false);
  });

  it("one cent below B_entry (473) triggers and sells at best bid - 2", async () => {
    const h = await opened();
    const r = h.book(
      [
        [79, 5],
        [78, 1],
      ],
      undefined,
      { at: T0 + 1_000 },
    );
    expect(r.trace).toMatchObject([
      { reason: "EXIT_TRIGGERED", detail: { qty: 6, bCents: 473, bEntryCents: 474 } },
      { reason: "SELL_SENT" },
    ]);
    expect(r.commands).toEqual([
      { kind: "SELL_IOC", intentId: "intent-2", orderId: "order-2", ticker: TICKER, qty: 6, limitCents: 77 },
    ]);
  });

  it("a sufficient fresh 78 bid exits at 76", async () => {
    const h = await opened();
    const r = h.book([[78, 10]], undefined, { at: T0 + 1_000 });
    expect(r.trace[0]).toMatchObject({ reason: "EXIT_TRIGGERED", detail: { bCents: 468, bEntryCents: 474 } });
    expect(r.commands).toMatchObject([{ kind: "SELL_IOC", qty: 6, limitCents: 76 }]);
  });

  it("75 best bid sells at 73; a 2 bid floors the price at 1", async () => {
    const h = await opened();
    expect(h.book([[75, 10]], undefined, { at: T0 + 1_000 }).commands).toMatchObject([{ qty: 6, limitCents: 73 }]);

    const h2 = await opened();
    expect(h2.book([[2, 10]], undefined, { at: T0 + 1_000 }).commands).toMatchObject([{ qty: 6, limitCents: 1 }]);
  });

  it("partial sale, then an 85 rebound: stays latched; the remainder sells 2 s after TERMINAL, priced from the fresh bid", async () => {
    const h = await opened();
    h.exchange.script("order-2", [
      { type: "FILL", qty: 2, priceCents: 78 },
      { type: "TERMINAL", filledQty: 2 },
    ]);
    h.clock.set(T0 + 1_000);
    await h.engine.submit(h.makeBook([[78, 10]], undefined, { at: T0 + 1_000 }));
    expect(await h.deliver()).toEqual([
      ["FILL_APPLIED", "EXIT_SELL_PENDING"],
      ["ORDER_TERMINAL", "EXIT_RETRY_WAIT"],
    ]);
    // 2 sold at 78 (fee 2): cash +154; cost removed 2 x floor(480/6) = 160, entry fees 2 x 1 = 2.
    expect(h.state.positions[TICKER]).toMatchObject({
      qty: 4,
      costCents: 320,
      feesCents: 4,
      exitFeesCents: 2,
      realizedPnlCents: 156 - 2 - 160 - 2,
    });
    expect(h.state.day.cashCents).toBe(49_514 + 154);

    // Rebound to 85 would no longer trigger, but the exit is latched; still inside the 2 s wait.
    const early = h.book([[85, 10]], undefined, { at: T0 + 2_999 });
    expect(early.commands).toEqual([]);
    expect(early.trace).toMatchObject([{ reason: "EXIT_RETRY_WAIT", detail: { retryAtMs: T0 + 3_000 } }]);
    expect(h.state.positions[TICKER]?.exit.latched).toBe(true);

    const retry = h.book([[85, 10]], undefined, { at: T0 + 3_000 });
    expect(retry.commands).toEqual([
      { kind: "SELL_IOC", intentId: "intent-3", orderId: "order-3", ticker: TICKER, qty: 4, limitCents: 83 },
    ]);
  });

  it("no bids: triggers (unfillable = 0) but is blocked, then sells on the next book with bids", async () => {
    const h = await opened();
    const empty = h.book([], undefined, { at: T0 + 1_000 });
    expect(empty.trace).toMatchObject([
      { reason: "EXIT_TRIGGERED", detail: { bCents: 0, bEntryCents: 474 } },
      { reason: "EXIT_BLOCKED_NO_BID" },
      { reason: "EXIT_ALERT", detail: { reason: "EXIT_BLOCKED_NO_BID", qty: 6 } },
    ]);
    expect(empty.commands).toEqual([]);
    expect(h.book([[77, 10]], undefined, { at: T0 + 1_500 }).commands).toMatchObject([{ qty: 6, limitCents: 75 }]);
  });

  it("stale data never triggers, and a latched exit does not sell from a stale book", async () => {
    const h = await opened();
    // A stale low book is ignored at intake: no trigger.
    expect(reasons(h.book([[50, 10]], undefined, { at: T0 + 3_001, executedAtMs: T0 + 1_000 }))).toEqual(["STALE"]); // the only arm was already consumed by the buy: nothing to reset
    expect(h.state.positions[TICKER]?.exit.latched).toBe(false);

    // Latch on a fresh empty book, then let it go stale: a later trade cannot sell from it.
    h.book([], undefined, { at: T0 + 4_000 });
    expect(h.state.positions[TICKER]?.exit.latched).toBe(true);
    const later = h.trade(75, { at: T0 + 6_001 });
    expect(later.commands).toEqual([]);
    expect(later.trace).toContainEqual(expect.objectContaining({ reason: "EXIT_BLOCKED_STALE", detail: { bookAgeMs: 2_001 } }));
  });

  it("never oversells: one sell in flight at a time, and sell fills above order or owned qty are rejected", async () => {
    const h = await opened();
    h.book([[78, 10]], undefined, { at: T0 + 1_000 }); // order-2: sell 6
    const second = h.book([[70, 10]], undefined, { at: T0 + 1_100 });
    expect(second.commands).toEqual([]);
    expect(second.trace).toMatchObject([{ reason: "EXIT_SELL_PENDING", detail: { orderId: "order-2" } }]);

    h.exchange.respond("order-2", "SELL", [
      { type: "FILL", qty: 7, priceCents: 76 }, // more than the order
      { type: "FILL", qty: 4, priceCents: 76 },
      { type: "FILL", qty: 2, priceCents: 76, fillId: "f-ok" },
    ]);
    const results = await h.deliver();
    expect(results[0]).toEqual(["OVERFILL", "EXIT_SELL_PENDING"]);
    expect(results[1]![0]).toBe("FILL_APPLIED");
    expect(results[2]![0]).toBe("FILL_APPLIED");
    expect(h.state.positions[TICKER]?.qty).toBe(0);

    // Defensive check: a sell fill larger than what we own is refused.
    const h2 = await opened();
    h2.book([[78, 10]], undefined, { at: T0 + 1_000 });
    h2.state.positions[TICKER]!.qty = 1; // pretend only 1 is owned
    h2.exchange.respond("order-2", "SELL", [{ type: "FILL", qty: 2, priceCents: 76 }]);
    expect((await h2.deliver())[0]![0]).toBe("FILL_EXCEEDS_POSITION");
    expect(h2.state.positions[TICKER]?.qty).toBe(1);
  });

  it("closing the position clears the latch, starts the cooldown and records P&L; sales never touch buy spend or count", async () => {
    const h = await opened();
    h.exchange.script("order-2", [
      { type: "FILL", qty: 6, priceCents: 76 },
      { type: "TERMINAL", filledQty: 6 },
    ]);
    h.clock.set(T0 + 1_000);
    await h.engine.submit(h.makeBook([[78, 10]], undefined, { at: T0 + 1_000 }));
    const results = await h.deliver();
    expect(results[0]).toEqual(["FILL_APPLIED", "POSITION_CLOSED"]);
    expect(h.state.positions[TICKER]).toMatchObject({
      qty: 0,
      costCents: 0,
      feesCents: 0,
      exitFeesCents: 6,
      realizedPnlCents: 456 - 6 - 480 - 6, // -36
      exit: { latched: false, activeSellOrderId: null, lastSellTerminalAtMs: T0 + 1_000 },
    });
    expect(h.state.day).toMatchObject({ cashCents: 49_514 + 450, grossBuySpendCents: 486, filledBuysToday: 1 });
    expect(h.state.signals[TICKER]).toMatchObject({ consumed: true, cooldownUntilMs: T0 + 61_000 });
  });

  it("the entry reference survives save/load, and exits do not wait for RESUME", async () => {
    const h = await opened();
    const file = join(await mkdtemp(join(tmpdir(), "kairos-")), "state.json");
    await saveState(h.state, file);
    h.restart(await loadState(file));
    expect(h.state.needsResume).toBe(true);
    expect(h.state.positions[TICKER]).toMatchObject({ entryProceedsCents: 474, entryBook: { yesBids: [[79, 10]] } });

    expect(h.book([[79, 10]], undefined, { at: T0 + 1_000 }).commands).toEqual([]);
    const r = h.book(
      [
        [79, 5],
        [78, 1],
      ],
      undefined,
      { at: T0 + 1_100 },
    );
    expect(r.commands).toMatchObject([{ kind: "SELL_IOC", qty: 6, limitCents: 77 }]);
  });

  it("the latch survives save/load: after a rebound the reloaded engine still sells", async () => {
    const h = await opened();
    h.book([], undefined, { at: T0 + 1_000 }); // latched, blocked (no bids)
    const file = join(await mkdtemp(join(tmpdir(), "kairos-")), "state.json");
    await saveState(h.state, file);
    h.restart(await loadState(file));
    expect(h.state.positions[TICKER]?.exit.latched).toBe(true);
    const r = h.book([[85, 10]], undefined, { at: T0 + 1_500 });
    expect(r.commands).toMatchObject([{ kind: "SELL_IOC", qty: 6, limitCents: 83 }]);
  });

  it("OFF mode latches but does not sell", async () => {
    const h = await opened();
    h.state.mode = "OFF";
    const r = h.book([[78, 10]], undefined, { at: T0 + 1_000 });
    expect(reasons(r)).toEqual(["EXIT_TRIGGERED", "MODE_BLOCKS_SELL"]);
    expect(r.commands).toEqual([]);
    expect(sells(h)).toEqual([]);
  });
});
