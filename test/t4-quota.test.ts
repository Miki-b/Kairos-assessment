import { describe, expect, it } from "vitest";
import type { ExchangeAdapter } from "../src/exchange/adapter.js";
import { exposureCents } from "../src/sizing.js";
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
      { kind: "SKIP", reason: "QUOTA_FULL", detail: { filledBuysToday: 99, pendingEntrySlots: 1, max: 100 } },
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
    expect(reasons(cross(99, 1))).toEqual(["CROSSING", "QUOTA_FULL"]);
    expect(reasons(cross(100, 0))).toEqual(["CROSSING", "QUOTA_FULL"]);
  });

  it.todo("a partial first fill converts the reserved slot to the 100th count (needs fills, step 5)");
  it.todo("later fills on the same order add no count (needs fills, step 5)");
  it.todo("a confirmed whole-order zero fill releases the unused slot (needs outcomes, step 5)");
  it.todo("at 100 filled buys a protective exit still works (needs exits, step 6)");
});

describe("T4 exposure caps and slots", () => {
  /** Arm and cross on a ticker with the good book; returns the crossing result. */
  function cross(h: Harness, ticker = "MKT-A", gameId = GAME) {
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
