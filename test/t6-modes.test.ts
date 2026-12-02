import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadState, saveState } from "../src/persistence.js";
import type { Mode, OperatorActionKind } from "../src/types.js";
import { Harness, T0, reasons } from "./helpers.js";

let opN = 0;
const op = (h: Harness, action: OperatorActionKind) =>
  h.engine.submit({ kind: "OPERATOR", id: `op-${++opN}`, action, atMs: h.clock.now() });

const modeDetail = (r: Awaited<ReturnType<typeof op>>) =>
  r.trace.filter((t) => t.reason === "MODE_CHANGED" || t.reason === "MODE_UNCHANGED").map((t) => t.detail);

describe("T6 Pause and operator actions", () => {
  it("Pause from each of the five modes, and repeated EXIT_ONLY clicks", async () => {
    // LIVE -> EXIT_ONLY; EXIT_ONLY unchanged; OFF/STOPPING/DEMO rejected and left unchanged
    // (brief: "leaves OFF/STOPPING unchanged"; Scenario 1: "disable or reject it").
    const expected: Record<Mode, "EXIT_ONLY" | "unchanged" | "rejected"> = {
      LIVE: "EXIT_ONLY",
      EXIT_ONLY: "unchanged",
      OFF: "rejected",
      DEMO: "rejected",
      STOPPING: "rejected",
    };
    for (const [from, outcome] of Object.entries(expected) as [Mode, string][]) {
      const h = new Harness({ mode: from });
      // STOPPING only lasts while an order is open; with none it completes to OFF on the next event.
      if (from === "STOPPING") h.seedPendingBuy("open-1", "MKT-Z", "GAME-Z", 81);
      const r = await op(h, "PAUSE");
      expect(r.commands).toEqual([]);
      if (outcome === "rejected") {
        expect(h.state.mode).toBe(from);
        expect(r.trace).toMatchObject([{ reason: "MODE_TRANSITION_REJECTED", detail: { action: "PAUSE", from } }]);
      } else {
        const to = outcome === "unchanged" ? from : "EXIT_ONLY";
        expect(h.state.mode).toBe(to);
        expect(modeDetail(r)).toEqual([{ from, to, actor: "operator", cause: "PAUSE" }]);
      }
    }

    const h = new Harness({ mode: "LIVE" });
    await op(h, "PAUSE");
    for (let i = 0; i < 3; i++) {
      const again = await op(h, "PAUSE");
      expect(reasons(again)).toEqual(["MODE_UNCHANGED"]);
      expect(again.commands).toEqual([]);
    }
    expect(h.state.mode).toBe("EXIT_ONLY");
  });

  it("Pause cancels a pending buy exactly once; the reservation is held until TERMINAL", async () => {
    const h = new Harness();
    await h.enter("MKT-A", T0); // order-1 pending
    const pause = await op(h, "PAUSE");
    expect(pause.commands).toEqual([{ kind: "CANCEL", orderId: "order-1", ticker: "MKT-A" }]);
    expect(reasons(pause)).toEqual(["MODE_CHANGED", "CANCEL_SENT"]); // the arm was consumed by the buy: no ARM_RESET
    expect((await op(h, "PAUSE")).commands).toEqual([]); // no second cancel
    expect(h.state.reservations["order-1"]?.remainingCents).toBe(486);

    h.exchange.respond("order-1", "BUY", [{ type: "TERMINAL", filledQty: 0 }]);
    await h.deliver();
    expect(h.state.reservations).toEqual({});
    expect(h.exchange.sent.map((c) => c.kind)).toEqual(["BUY_IOC", "CANCEL"]);
  });

  it("START: OFF -> LIVE; invalid transitions are rejected with a trace, never thrown", async () => {
    const h = new Harness({ mode: "OFF" });
    expect(modeDetail(await op(h, "START"))).toEqual([{ from: "OFF", to: "LIVE", actor: "operator", cause: "START" }]);
    const again = await op(h, "START");
    expect(again.trace).toMatchObject([{ reason: "MODE_TRANSITION_REJECTED", detail: { action: "START", from: "LIVE" } }]);
    expect(h.state.mode).toBe("LIVE");

    for (const mode of ["OFF", "DEMO"] as Mode[]) {
      const h2 = new Harness({ mode });
      const stop = await op(h2, "STOP");
      expect(reasons(stop)).toEqual(["MODE_TRANSITION_REJECTED"]);
      expect(h2.state.mode).toBe(mode);
    }
  });

  it("RESUME: EXIT_ONLY -> LIVE when not halted", async () => {
    const h = new Harness({ mode: "EXIT_ONLY" });
    expect(modeDetail(await op(h, "RESUME"))).toEqual([{ from: "EXIT_ONLY", to: "LIVE", actor: "operator", cause: "RESUME" }]);
  });

  it("STOP cancels every open order, then becomes OFF once none are open", async () => {
    const h = new Harness();
    await h.openPosition("MKT-A", T0); // order-1 filled
    h.clock.set(T0 + 1_000);
    await h.engine.submit(h.makeBook([[78, 10]], undefined, { ticker: "MKT-A", at: T0 + 1_000 })); // order-2 sell
    h.value(468, T0 + 1_000); // MKT-A still held: a fresh valuation avoids DATA_HALT
    await h.enter("MKT-B", T0 + 1_000, "GAME-2"); // order-3 buy
    const stop = await op(h, "STOP");
    expect(h.state.mode).toBe("STOPPING");
    expect(stop.commands).toEqual([
      { kind: "CANCEL", orderId: "order-2", ticker: "MKT-A" },
      { kind: "CANCEL", orderId: "order-3", ticker: "MKT-B" },
    ]);

    // STOPPING never sends a new buy or sell.
    expect((await h.enter("MKT-C", T0 + 2_000)).commands).toEqual([]);

    h.exchange.respond("order-2", "SELL", [{ type: "TERMINAL", filledQty: 0 }]);
    h.exchange.respond("order-3", "BUY", [{ type: "TERMINAL", filledQty: 0 }]);
    const results = await h.exchange.deliverAll(h.engine);
    expect(results.flatMap((r) => r.commands)).toEqual([]); // the latched exit is not retried while stopping
    expect(h.state.mode).toBe("OFF");
    expect(h.state.trace.at(-1)).toMatchObject({
      reason: "MODE_CHANGED",
      detail: { from: "STOPPING", to: "OFF", actor: "engine", cause: "STOP_COMPLETE" },
    });
  });

  it("STOP with nothing open goes straight through STOPPING to OFF", async () => {
    const h = new Harness();
    const stop = await op(h, "STOP");
    expect(modeDetail(stop)).toEqual([
      { from: "LIVE", to: "STOPPING", actor: "operator", cause: "STOP" },
      { from: "STOPPING", to: "OFF", actor: "engine", cause: "STOP_COMPLETE" },
    ]);
    expect(stop.commands).toEqual([]);
  });
});

describe("T6 simulated write commands per mode", () => {
  /**
   * Same situation in every mode: a held position whose stop is hit, a pending buy on another
   * contract, and a fresh crossing on a third. Returns every command the engine emitted.
   */
  async function writesIn(mode: Mode) {
    const h = new Harness();
    await h.openPosition("MKT-A", T0);
    h.value(474, T0 + 100); // MKT-A held: fresh valuation so entries are not blocked by DATA_HALT
    await h.enter("MKT-B", T0 + 100, "GAME-2"); // order-2 pending buy (separate games: per-game cap)
    const sentBefore = h.exchange.sent.length;
    h.state.mode = mode;
    h.clock.set(T0 + 1_000);
    const exit = await h.engine.submit(h.makeBook([[78, 10]], undefined, { ticker: "MKT-A", at: T0 + 1_000 }));
    h.value(468, T0 + 1_100);
    const entry = await h.enter("MKT-C", T0 + 1_100, "GAME-3");
    return { h, commands: [...exit.commands, ...entry.commands], newlySent: h.exchange.sent.slice(sentBefore) };
  }

  it("LIVE: the triggered exit sells and the crossing buys", async () => {
    const { commands } = await writesIn("LIVE");
    expect(commands.map((c) => c.kind)).toEqual(["SELL_IOC", "BUY_IOC"]);
  });

  it("EXIT_ONLY: sells only, no buys", async () => {
    const { commands } = await writesIn("EXIT_ONLY");
    expect(commands.map((c) => c.kind)).toEqual(["SELL_IOC"]);
  });

  it("OFF and DEMO: no production writes at all (the exit latches but does not sell)", async () => {
    for (const mode of ["OFF", "DEMO"] as Mode[]) {
      const { h, newlySent } = await writesIn(mode);
      expect(newlySent, mode).toEqual([]);
      expect(h.state.positions["MKT-A"]?.exit.latched).toBe(true);
      expect(h.state.trace.some((t) => t.reason === "MODE_BLOCKS_SELL")).toBe(true);
      // Pause and Stop do not make them write either (the pending buy is not cancelled).
      const sentBefore = h.exchange.sent.length;
      await op(h, "PAUSE");
      await op(h, "STOP");
      expect(h.exchange.sent.length).toBe(sentBefore);
      expect(h.state.mode).toBe(mode);
    }
  });

  it("STOPPING: only cancellation of existing orders", async () => {
    const h = new Harness();
    await h.openPosition("MKT-A", T0);
    h.value(474, T0 + 100);
    await h.enter("MKT-B", T0 + 100, "GAME-2"); // order-2 pending
    const before = h.exchange.sent.length;
    await op(h, "STOP");
    h.clock.set(T0 + 1_000);
    await h.engine.submit(h.makeBook([[78, 10]], undefined, { ticker: "MKT-A", at: T0 + 1_000 }));
    await h.enter("MKT-C", T0 + 1_100);
    expect(h.exchange.sent.slice(before)).toEqual([{ kind: "CANCEL", orderId: "order-2", ticker: "MKT-B" }]);
  });

  it("fills and outcomes for already-sent orders are applied in every mode", async () => {
    for (const mode of ["LIVE", "EXIT_ONLY", "OFF", "DEMO", "STOPPING"] as Mode[]) {
      const h = new Harness();
      await h.enter("MKT-A", T0);
      h.state.mode = mode;
      h.exchange.respond("order-1", "BUY", [
        { type: "FILL", qty: 6, priceCents: 80 },
        { type: "TERMINAL", filledQty: 6 },
      ]);
      await h.deliver();
      expect(h.state.positions["MKT-A"]?.qty, mode).toBe(6);
      expect(h.state.reservations, mode).toEqual({});
    }
  });
});

describe("T6 loss halt", () => {
  const valuation = (h: Harness, cents: number) =>
    h.engine.submit({ kind: "VALUATION", id: `val-${++opN}`, liquidationValueCents: cents, atMs: h.clock.now() });
  const deposit = (h: Harness, cents: number) =>
    h.engine.submit({ kind: "EXTERNAL_FLOW", id: `flow-${++opN}`, amountCents: cents, atMs: h.clock.now() });

  it("E0 500, F 0, C 400, L 75: loss = 25.00 = threshold -> halts (equality triggers)", async () => {
    const h = new Harness({ cashCents: 40_000 });
    const r = await valuation(h, 7_500);
    expect(r.trace).toMatchObject([
      { reason: "VALUATION_APPLIED" },
      { reason: "LOSS_HALT", detail: { loss: 2_500, E0: 50_000, F: 0, C: 40_000, L: 7_500, thresholdCents: 2_500, mode: "LIVE" } },
      { reason: "MODE_CHANGED", detail: { from: "LIVE", to: "EXIT_ONLY", actor: "risk", cause: "LOSS_HALT" } },
    ]);
    expect(h.state.riskHalted).toBe(true);
    expect(h.state.mode).toBe("EXIT_ONLY");
  });

  it("L 76: loss 24.00 is below the threshold -> no halt", async () => {
    const h = new Harness({ cashCents: 40_000 });
    expect(reasons(await valuation(h, 7_600))).toEqual(["VALUATION_APPLIED"]);
    expect(h.state.riskHalted).toBe(false);
    expect(h.state.mode).toBe("LIVE");
  });

  it("a $100 external allocation plus the matching cash increase does not hide the loss", async () => {
    // L = 75 seeded (as the brief allows), then the deposit: C 500, F 100 ->
    // loss = 500 + 100 - 500 - 75 = 25.00, still halts.
    const h = new Harness({ cashCents: 40_000 });
    h.state.day.liquidationValueCents = 7_500;
    h.state.day.valuationAtMs = T0; // a fresh supplied valuation
    const dep = await deposit(h, 10_000);
    expect(h.state.day).toMatchObject({ cashCents: 50_000, externalFlowsCents: 10_000 });
    expect(dep.trace[1]).toMatchObject({ reason: "LOSS_HALT", detail: { loss: 2_500, F: 10_000, C: 50_000, L: 7_500 } });

    // Halted first, deposit later: stays halted.
    const h2 = new Harness({ cashCents: 40_000 });
    await valuation(h2, 7_500);
    await deposit(h2, 10_000);
    expect(h2.state.riskHalted).toBe(true);
  });

  it("halt in OFF, DEMO or STOPPING sets riskHalted but grants no write permission", async () => {
    for (const mode of ["OFF", "DEMO", "STOPPING"] as Mode[]) {
      const h = new Harness({ cashCents: 40_000, mode });
      if (mode === "STOPPING") h.seedPendingBuy("open-1", "MKT-Z", "GAME-Z", 81);
      const r = await valuation(h, 7_500);
      expect(h.state.riskHalted).toBe(true);
      expect(h.state.mode, mode).toBe(mode);
      expect(r.commands).toEqual([]);
    }
  });

  it("a halt blocks new buys, keeps latched exits working, does not close held positions, survives save/load, RESUME, START, a deposit and a price bounce", async () => {
    // Start with L = 90 (loss 0.28). Two buys of 486 leave cash 40,000; L = 75 -> loss 25.00 -> halt.
    const h = new Harness({ cashCents: 40_972 });
    await valuation(h, 9_000);
    await h.openPosition("MKT-A", T0);
    h.value(9_000, T0 + 99); // the fill made the earlier valuation stale; a fresh one precedes the next entry
    await h.openPosition("MKT-B", T0 + 100, "GAME-2");
    expect(h.state.day.cashCents).toBe(40_000);
    const halt = await valuation(h, 7_500);
    expect(halt.trace.map((t) => t.reason)).toContain("LOSS_HALT");
    expect(halt.commands).toEqual([]); // nothing is sold just because of the halt
    expect(h.state.positions["MKT-A"]?.qty).toBe(6);
    expect(h.state.positions["MKT-B"]?.qty).toBe(6);

    // New buys are blocked.
    const buy = await h.enter("MKT-C", T0 + 1_000);
    expect(buy.commands).toEqual([]);
    expect(buy.trace).toContainEqual(expect.objectContaining({ reason: "MODE_NOT_LIVE" }));

    // A triggered exit still sells; the untriggered position is left alone.
    h.clock.set(T0 + 1_100);
    const exit = await h.engine.submit(h.makeBook([[78, 10]], undefined, { ticker: "MKT-A", at: T0 + 1_100 }));
    expect(exit.commands).toMatchObject([{ kind: "SELL_IOC", ticker: "MKT-A", qty: 6, limitCents: 76 }]);
    h.clock.set(T0 + 1_200);
    const hold = await h.engine.submit(h.makeBook([[79, 10]], undefined, { ticker: "MKT-B", at: T0 + 1_200 }));
    expect(hold.commands).toEqual([]);

    // Survives save/load + RESUME + START + deposit + valuation bounce.
    const file = join(await mkdtemp(join(tmpdir(), "kairos-")), "state.json");
    await saveState(h.state, file);
    h.restart(await loadState(file));
    expect(h.state).toMatchObject({ riskHalted: true, mode: "EXIT_ONLY" });
    // Same local day: RESUME fails with a reason; nothing changes.
    const resume = await op(h, "RESUME");
    expect(resume.trace).toMatchObject([{ reason: "MODE_TRANSITION_REJECTED", detail: { action: "RESUME", why: "RISK_HALTED" } }]);
    await deposit(h, 50_000);
    await valuation(h, 20_000);
    expect(h.state).toMatchObject({ riskHalted: true, mode: "EXIT_ONLY" });
    const blocked = await h.enter("MKT-D", T0 + 5_000);
    expect(blocked.commands).toEqual([]);

    // START while halted fails with a reason.
    const h3 = new Harness({ cashCents: 40_000, mode: "OFF" });
    await valuation(h3, 7_500);
    const start = await op(h3, "START");
    expect(start.trace).toMatchObject([{ reason: "MODE_TRANSITION_REJECTED", detail: { action: "START", why: "RISK_HALTED" } }]);
    expect(h3.state.mode).toBe("OFF");
  });

  it("the halt cancels a pending buy when LIVE becomes EXIT_ONLY", async () => {
    const h = new Harness({ cashCents: 40_000 });
    await h.enter("MKT-A", T0);
    const halt = await valuation(h, 7_500);
    expect(halt.commands).toEqual([{ kind: "CANCEL", orderId: "order-1", ticker: "MKT-A" }]);
  });
});
