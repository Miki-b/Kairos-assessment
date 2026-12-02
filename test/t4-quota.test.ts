import { describe, expect, it } from "vitest";
import type { ExchangeAdapter } from "../src/exchange/adapter.js";
import { exposureCents, pendingEntrySlots } from "../src/sizing.js";
import type { Command } from "../src/types.js";
import { GAME, Harness, T0, reasons } from "./helpers.js";

/** Yield to the event loop (no real sleep): lets other pending promises run. */
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

/** Adapter that awaits several event-loop turns per command, like a network call would. */
class SlowAdapter implements ExchangeAdapter {
  readonly sent: Command[] = [];
  /** Engine trace length at the moment each send finished. */
  readonly traceLenAtSendEnd: number[] = [];

  constructor(private readonly h: () => Harness) {}

  async send(command: Command): Promise<void> {
    await tick();
    await tick();
    this.sent.push(command);
    this.traceLenAtSendEnd.push(this.h().state.trace.length);
  }
}

/** Arm two tickers and give both a fresh good book, so both crossings would pass on their own. */
function armTwo(h: Harness) {
  for (const ticker of ["MKT-A", "MKT-B"]) {
    h.trade(79, { ticker, at: T0 });
    h.book(undefined, undefined, { ticker, at: T0 + 500 });
  }
  h.clock.set(T0 + 1000);
}

describe("T4 quota and concurrent admission", () => {
  it("99 filled buys + two concurrent different-contract crossings: exactly one reserves and dispatches", async () => {
    let h!: Harness;
    const adapter = new SlowAdapter(() => h);
    h = new Harness({}, { adapter });
    h.state.day.filledBuysToday = 99;
    armTwo(h);

    const [a, b] = await Promise.all([
      h.engine.submit(h.makeTrade(80, { ticker: "MKT-A" })),
      h.engine.submit(h.makeTrade(80, { ticker: "MKT-B" })),
    ]);

    expect(a.commands).toMatchObject([{ kind: "BUY_IOC", ticker: "MKT-A", qty: 6 }]);
    expect(b.commands).toEqual([]);
    expect(b.trace).toMatchObject([
      { reason: "CROSSING", ticker: "MKT-B" },
      { kind: "SKIP", reason: "ENTRY_LIMIT_REACHED", detail: { filledBuysToday: 99, pendingEntrySlots: 1, max: 100 } },
    ]);
    expect(adapter.sent).toHaveLength(1);
    expect(Object.keys(h.state.reservations)).toEqual(["order-1"]);
    expect(h.state.reservations["order-1"]).toMatchObject({ remainingCents: 486, holdsEntrySlot: true });
    // No fill yet, so nothing is counted; the slot is held by the reservation.
    expect(h.state.day.filledBuysToday).toBe(99);

    // Serialization: B's first trace line was written only after A's dispatch had finished.
    expect(b.trace[0]!.n).toBeGreaterThanOrEqual(adapter.traceLenAtSendEnd[0]!);
  });

  it("with 98 filled buys both concurrent crossings are admitted", async () => {
    let h!: Harness;
    const adapter = new SlowAdapter(() => h);
    h = new Harness({}, { adapter });
    h.state.day.filledBuysToday = 98;
    armTwo(h);

    await Promise.all([
      h.engine.submit(h.makeTrade(80, { ticker: "MKT-A" })),
      h.engine.submit(h.makeTrade(80, { ticker: "MKT-B" })),
    ]);
    expect(adapter.sent.map((c) => c.ticker)).toEqual(["MKT-A", "MKT-B"]);
    expect(Object.keys(h.state.reservations)).toEqual(["order-1", "order-2"]);
  });

  it("quota formula: filled + pending + 1 <= 100", () => {
    const cross = (filled: number, pending: number) => {
      const h = new Harness();
      h.state.day.filledBuysToday = filled;
      for (let i = 0; i < pending; i++) h.seedPendingBuy(`seed-${i}`, `MKT-P${i}`, `GAME-P${i}`, 81);
      h.trade(79, { at: T0 });
      h.book(undefined, undefined, { at: T0 });
      return h.trade(80, { at: T0 + 1 });
    };
    expect(reasons(cross(99, 0))).toEqual(["CROSSING", "BUY_SENT"]);
    expect(reasons(cross(98, 1))).toEqual(["CROSSING", "BUY_SENT"]);
    expect(reasons(cross(99, 1))).toEqual(["CROSSING", "ENTRY_LIMIT_REACHED"]);
    expect(reasons(cross(100, 0))).toEqual(["CROSSING", "ENTRY_LIMIT_REACHED"]);
  });

  it("a partial first fill turns the reserved slot into the 100th count; later fills add no count", async () => {
    const h = new Harness();
    h.state.day.filledBuysToday = 99;
    await h.enter("MKT-A", T0); // order-1: 6 reserved at 486, holding the last slot
    expect(pendingEntrySlots(h.state)).toBe(1);

    h.exchange.respond("order-1", "BUY", [{ type: "FILL", qty: 2, priceCents: 80 }]);
    await h.deliver();
    // pending -> counted: 99 + 1 pending becomes 100 + 0 pending (the quota sum is unchanged).
    expect(h.state.day.filledBuysToday).toBe(100);
    expect(pendingEntrySlots(h.state)).toBe(0);
    expect(h.state.reservations["order-1"]).toMatchObject({ remainingCents: 486 - 162, holdsEntrySlot: false });

    h.exchange.respond("order-1", "BUY", [{ type: "FILL", qty: 1, priceCents: 79 }]);
    await h.deliver();
    expect(h.state.day.filledBuysToday).toBe(100);
    expect(h.state.reservations["order-1"]?.remainingCents).toBe(486 - 162 - 80);
    expect(h.state.positions["MKT-A"]).toMatchObject({ qty: 3, costCents: 239, feesCents: 3 });

    h.value(237, T0 + 999); // fresh valuation of the held 3 contracts, so DATA_HALT does not apply
    const next = await h.enter("MKT-B", T0 + 1_000, "GAME-2");
    expect(next.commands).toEqual([]);
    expect(next.trace[1]).toMatchObject({ reason: "ENTRY_LIMIT_REACHED", detail: { filledBuysToday: 100, pendingEntrySlots: 0 } });
  });

  it("a confirmed whole-order zero fill releases the unused slot and reservation", async () => {
    const h = new Harness();
    h.state.day.filledBuysToday = 99;
    await h.enter("MKT-A", T0);
    const blocked = await h.enter("MKT-B", T0 + 1_000);
    expect(blocked.trace[1]).toMatchObject({ reason: "ENTRY_LIMIT_REACHED", detail: { pendingEntrySlots: 1 } });

    h.clock.set(T0 + 2_000);
    h.exchange.respond("order-1", "BUY", [{ type: "TERMINAL", filledQty: 0 }]);
    expect(await h.deliver()).toEqual([["ORDER_TERMINAL", "RESERVATION_RELEASED"]]);
    expect(h.state.reservations).toEqual({});
    expect(pendingEntrySlots(h.state)).toBe(0);
    expect(h.state.day).toMatchObject({ filledBuysToday: 99, cashCents: 50_000, grossBuySpendCents: 0 });
    const release = h.state.trace.find((t) => t.reason === "RESERVATION_RELEASED");
    expect(release?.detail).toMatchObject({ releasedCents: 486, slotReleased: true });
    // Confirmed unsuccessful attempt: 60 s cooldown on that contract.
    expect(h.state.signals["MKT-A"]).toMatchObject({ consumed: true, cooldownUntilMs: T0 + 62_000 });

    // The freed slot can be used by another contract (MKT-B is cooling down after its skip).
    const ok = await h.enter("MKT-C", T0 + 3_000);
    expect(ok.commands).toMatchObject([{ kind: "BUY_IOC", orderId: "order-2", ticker: "MKT-C" }]);
  });

  it("at 100 filled buys a protective exit still triggers and sells", async () => {
    const h = new Harness();
    h.state.day.filledBuysToday = 99;
    await h.openPosition("MKT-A", T0);
    expect(h.state.day.filledBuysToday).toBe(100);
    const r = h.book([[78, 10]], undefined, { ticker: "MKT-A", at: T0 + 1_000 });
    expect(reasons(r)).toEqual(["EXIT_TRIGGERED", "SELL_SENT"]);
    expect(r.commands).toMatchObject([{ kind: "SELL_IOC", ticker: "MKT-A", qty: 6, limitCents: 76 }]);
    expect(h.state.day.filledBuysToday).toBe(100);
  });
});

describe("T4 exposure caps and slots", () => {
  /** Arm and cross on a ticker with the good book; returns the crossing result. */
  function cross(h: Harness, ticker = "MKT-A", gameId = GAME) {
    // Seeded positions are held, so a fresh valuation is needed or entries stop at DATA_HALT.
    h.value(Object.values(h.state.positions).reduce((sum, p) => sum + p.costCents, 0), T0);
    h.trade(79, { ticker, gameId, at: T0 });
    h.book(undefined, undefined, { ticker, at: T0 });
    return h.trade(80, { ticker, gameId, at: T0 + 1 });
  }

  // Each contract needs 81 cents of headroom (80 cap + 1 fee).

  it("total cap 10,000: exactly 81 headroom (position + pending reservation) admits 1 contract to equality", () => {
    const h = new Harness();
    h.seedPosition("MKT-X", "GAME-2", 100, 9_000, 100); // 9,100 held
    h.seedPendingBuy("seed-1", "MKT-Y", "GAME-3", 819); // + 819 pending = 9,919
    const r = cross(h);
    expect(r.commands).toMatchObject([{ kind: "BUY_IOC", qty: 1 }]);
    expect(r.trace[1]).toMatchObject({ detail: { binding: "totalExposure", maxQty_totalExposure: 1 } });
    expect(exposureCents(h.state)).toBe(10_000);
  });

  it("total cap 10,000: one cent less headroom (80) blocks", () => {
    const h = new Harness();
    h.seedPosition("MKT-X", "GAME-2", 100, 9_000, 100);
    h.seedPendingBuy("seed-1", "MKT-Y", "GAME-3", 820); // 9,920
    const r = cross(h);
    expect(r.commands).toEqual([]);
    expect(r.trace[1]).toMatchObject({ kind: "SKIP", reason: "SIZE_ZERO", detail: { binding: "totalExposure" } });
    expect(exposureCents(h.state)).toBe(9_920);
  });

  it("per-game cap 1,000 aggregates two other tickers of the same game: equality admits", () => {
    const h = new Harness();
    h.seedPosition("MKT-B", GAME, 6, 480, 6); // 486 held in GAME-1
    h.seedPendingBuy("seed-2", "MKT-C", GAME, 433); // + 433 pending in GAME-1 = 919
    const r = cross(h, "MKT-A", GAME);
    expect(r.commands).toMatchObject([{ qty: 1 }]);
    expect(r.trace[1]).toMatchObject({ detail: { binding: "gameExposure" } });
    expect(exposureCents(h.state, GAME)).toBe(1_000);
  });

  it("per-game cap 1,000: one cent above blocks, while another game is unaffected", () => {
    const h = new Harness();
    h.seedPosition("MKT-B", GAME, 6, 480, 6);
    h.seedPendingBuy("seed-2", "MKT-C", GAME, 434); // 920 in GAME-1
    const blocked = cross(h, "MKT-A", GAME);
    expect(blocked.commands).toEqual([]);
    expect(blocked.trace[1]).toMatchObject({ reason: "SIZE_ZERO", detail: { binding: "gameExposure" } });

    const other = cross(h, "MKT-D", "GAME-9");
    expect(other.commands).toMatchObject([{ ticker: "MKT-D", qty: 6 }]);
  });

  it("slots: 19 active contracts admits, 20 blocks", () => {
    const withActive = (n: number) => {
      const h = new Harness();
      for (let i = 0; i < n; i++) h.seedPosition(`MKT-S${i}`, `GAME-S${i}`, 1, 0, 0);
      return cross(h);
    };
    expect(reasons(withActive(19))).toEqual(["CROSSING", "BUY_SENT"]);
    expect(withActive(20).trace[1]).toMatchObject({ reason: "SIZE_ZERO", detail: { binding: "slots", maxQty_slots: 0 } });
  });
});
