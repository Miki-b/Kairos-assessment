import { describe, expect, it } from "vitest";
import { GAME, Harness, T0, TICKER, reasons } from "./helpers.js";

const SEC = 1_000;

describe("T1 signal lifecycle and consumed skips", () => {
  it("79 -> 80 produces exactly one buy when guards pass", () => {
    const h = new Harness();
    expect(reasons(h.trade(79, { at: T0 }))).toEqual(["ARMED"]);
    h.book(undefined, undefined, { at: T0 + 1 * SEC });
    const r = h.trade(80, { at: T0 + 2 * SEC });

    expect(r.commands).toEqual([
      { kind: "BUY_IOC", intentId: "intent-1", orderId: "order-1", ticker: TICKER, gameId: GAME, qty: 6, limitCents: 80 },
    ]);
    expect(reasons(r)).toEqual(["CROSSING", "BUY_SENT"]);

    // The arm is used up: another low and crossing do nothing while the entry is outstanding.
    expect(reasons(h.trade(79, { at: T0 + 3 * SEC }))).toEqual(["ARM_CONSUMED"]);
    h.book(undefined, undefined, { at: T0 + 4 * SEC });
    const again = h.trade(80, { at: T0 + 5 * SEC });
    expect(again.commands).toEqual([]);
    expect(reasons(again)).toEqual(["ARM_CONSUMED"]);
    expect(h.allCommands()).toHaveLength(1);
  });

  it("an already-high startup price cannot trigger", () => {
    const h = new Harness();
    h.book(undefined, undefined, { at: T0 });
    // First trade ever seen has no previous price, so it is never a crossing.
    expect(h.trade(80, { at: T0 + 1 }).trace).toEqual([]);
    // 85 -> 80 is not a crossing from below either.
    expect(h.trade(85, { at: T0 + 2 }).trace).toEqual([]);
    expect(h.trade(80, { at: T0 + 3 }).trace).toEqual([]);
    expect(h.allCommands()).toEqual([]);
    expect(h.state.signals[TICKER]?.armedUntilMs).toBeNull();
  });

  it("a crossing after the arm window expires does nothing", () => {
    const h = new Harness();
    h.trade(79, { at: T0 });
    h.book(undefined, undefined, { at: T0 + 60 * SEC });
    const r = h.trade(80, { at: T0 + 60 * SEC + 1 });
    expect(r.commands).toEqual([]);
    expect(reasons(r)).toEqual(["ARM_EXPIRED"]);
    // Expiry is not a skip: no cooldown starts.
    expect(h.state.signals[TICKER]?.cooldownUntilMs).toBeNull();
  });

  it("a crossing exactly at arm expiry is valid and buys", () => {
    const h = new Harness();
    h.trade(79, { at: T0 });
    expect(h.state.signals[TICKER]?.armedUntilMs).toBe(T0 + 60 * SEC);
    h.book(undefined, undefined, { at: T0 + 59 * SEC });
    const r = h.trade(80, { at: T0 + 60 * SEC });
    expect(reasons(r)).toEqual(["CROSSING", "BUY_SENT"]);
    expect(r.commands).toMatchObject([{ kind: "BUY_IOC", qty: 6 }]);
  });

  it("a newer low renews the arm", () => {
    const h = new Harness();
    h.trade(79, { at: T0 });
    expect(reasons(h.trade(78, { at: T0 + 30 * SEC }))).toEqual(["ARM_RENEWED"]);
    h.book(undefined, undefined, { at: T0 + 80 * SEC });
    const r = h.trade(80, { at: T0 + 80 * SEC }); // past the first arm, inside the renewed one
    expect(r.commands).toMatchObject([{ kind: "BUY_IOC" }]);
  });

  it("duplicate events are ignored and cannot re-arm or re-buy", () => {
    const h = new Harness();
    h.trade(79, { at: T0, id: "low-1" });
    // Replaying the low later (same id) must not renew the arm.
    const dup = h.trade(79, { at: T0 + 50 * SEC, id: "low-1" });
    expect(reasons(dup)).toEqual(["DUPLICATE_EVENT"]);
    expect(h.state.signals[TICKER]?.armedUntilMs).toBe(T0 + 60 * SEC);

    h.book(undefined, undefined, { at: T0 + 55 * SEC });
    expect(h.trade(80, { at: T0 + 55 * SEC, id: "cross-1" }).commands).toHaveLength(1);
    const dupCross = h.trade(80, { at: T0 + 56 * SEC, id: "cross-1" });
    expect(dupCross.commands).toEqual([]);
    expect(reasons(dupCross)).toEqual(["DUPLICATE_EVENT"]);
    expect(h.allCommands()).toHaveLength(1);
  });

  it("out-of-order trades and books are ignored", () => {
    const h = new Harness();
    h.trade(79, { at: T0, seq: 5 });
    h.book(undefined, undefined, { at: T0, seq: 7 });

    const r = h.trade(80, { at: T0 + 1, seq: 4 });
    expect(r.commands).toEqual([]);
    expect(r.trace).toMatchObject([{ reason: "OUT_OF_ORDER", detail: { seq: 4, lastSeq: 5 } }]);
    expect(h.state.signals[TICKER]?.lastTradePriceCents).toBe(79);

    // Equal seq is also out of order; the stored book stays the seq-7 one.
    expect(reasons(h.book([[1, 1]], [[1, 1]], { at: T0 + 2, seq: 7 }))).toEqual(["OUT_OF_ORDER"]);
    expect(h.state.books[TICKER]?.seq).toBe(7);
  });

  it("stale and future-dated events are ignored; exactly 2000 ms old is fresh", () => {
    const h = new Harness();
    // Stale low: never accepted, so the next trade is the first one seen and cannot cross.
    expect(reasons(h.trade(79, { at: T0 + 2001, executedAtMs: T0 }))).toEqual(["STALE"]);
    expect(h.trade(80, { at: T0 + 2002 }).trace).toEqual([]);

    const h2 = new Harness();
    expect(reasons(h2.trade(79, { at: T0, executedAtMs: T0 + 1 }))).toEqual(["FUTURE_TIMESTAMP"]);
    expect(reasons(h2.trade(79, { at: T0 + 2000, executedAtMs: T0 }))).toEqual(["ARMED"]);
    h2.book(undefined, undefined, { at: T0 + 3000 });
    // Stale crossing: ignored, and (Scenario 1) stale feed data resets that contract's arming.
    const stale = h2.trade(80, { at: T0 + 5001, executedAtMs: T0 + 3000 });
    expect(stale.trace).toMatchObject([{ reason: "STALE" }, { reason: "ARM_RESET", detail: { cause: "STALE_DATA" } }]);
    expect(h2.allCommands()).toEqual([]);
    // A fresh 80 afterwards is not a crossing (no previous price after the reset)...
    h2.book(undefined, undefined, { at: T0 + 5500 });
    expect(h2.trade(80, { at: T0 + 6000 }).commands).toEqual([]);
    // ...a fresh low must arm again before a new crossing buys. No cooldown was started.
    expect(reasons(h2.trade(79, { at: T0 + 6500 }))).toEqual(["ARMED"]);
    expect(h2.trade(80, { at: T0 + 7000 }).commands).toHaveLength(1);
  });

  it("a stale book at crossing skips with NO_FRESH_BOOK", () => {
    const h = new Harness();
    h.trade(79, { at: T0 });
    h.book(undefined, undefined, { at: T0 });
    const r = h.trade(80, { at: T0 + 2001 });
    expect(r.commands).toEqual([]);
    expect(r.trace).toMatchObject([{ reason: "CROSSING" }, { kind: "SKIP", reason: "NO_FRESH_BOOK", detail: { bookAgeMs: 2001 } }]);
  });

  it("81 ask at crossing skips; a later 80 ask does not revive it; after cooldown a new low + crossing buys", () => {
    const h = new Harness();
    h.trade(79, { at: T0 });
    h.book([[79, 10]], [[19, 10]], { at: T0 + 500 }); // YES ask = 81
    const skip = h.trade(80, { at: T0 + 1 * SEC });
    expect(skip.commands).toEqual([]);
    expect(skip.trace).toMatchObject([
      { reason: "CROSSING" },
      { kind: "SKIP", reason: "ASK_ABOVE_CAP", detail: { askCents: 81, capCents: 80 } },
    ]);
    const cooldownEnd = T0 + 61 * SEC;
    expect(h.state.signals[TICKER]).toMatchObject({ consumed: true, cooldownUntilMs: cooldownEnd });

    // Ask improves to 80: books alone never trigger, and the consumed arm does not revive.
    expect(h.book(undefined, undefined, { at: T0 + 2 * SEC }).commands).toEqual([]);
    expect(reasons(h.trade(79, { at: T0 + 3 * SEC }))).toEqual(["IN_COOLDOWN"]);
    expect(reasons(h.trade(80, { at: T0 + 4 * SEC }))).toEqual(["ARM_CONSUMED"]);

    // Low during cooldown, crossing right after it ends: still no new low after cooldown.
    expect(reasons(h.trade(79, { at: cooldownEnd - 1 }))).toEqual(["IN_COOLDOWN"]);
    h.book(undefined, undefined, { at: cooldownEnd });
    expect(reasons(h.trade(80, { at: cooldownEnd }))).toEqual(["ARM_CONSUMED"]);
    expect(h.allCommands()).toEqual([]);

    // New low after cooldown, then a new crossing: qualifies.
    expect(reasons(h.trade(79, { at: cooldownEnd + 1 * SEC }))).toEqual(["ARMED"]);
    h.book(undefined, undefined, { at: cooldownEnd + 2 * SEC });
    const buy = h.trade(80, { at: cooldownEnd + 2 * SEC });
    expect(reasons(buy)).toEqual(["CROSSING", "BUY_SENT"]);
    expect(buy.commands).toMatchObject([{ kind: "BUY_IOC", qty: 6, limitCents: 80 }]);
  });

  it("a crossing outside LIVE mode is skipped and starts a cooldown", () => {
    const h = new Harness({ mode: "EXIT_ONLY" });
    h.trade(79, { at: T0 });
    h.book(undefined, undefined, { at: T0 });
    const r = h.trade(80, { at: T0 + 1 });
    expect(r.commands).toEqual([]);
    expect(r.trace).toMatchObject([{ reason: "CROSSING" }, { reason: "MODE_NOT_LIVE", detail: { mode: "EXIT_ONLY" } }]);
    expect(h.state.signals[TICKER]?.cooldownUntilMs).toBe(T0 + 1 + 60 * SEC);
  });
});
