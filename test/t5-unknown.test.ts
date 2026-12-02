import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadState, saveState } from "../src/persistence.js";
import { newSignal } from "../src/signal.js";
import { exposureCents, pendingEntrySlots } from "../src/sizing.js";
import type { OrderOutcomeEvent } from "../src/types.js";
import { Harness, T0, reasons } from "./helpers.js";

const tempFile = async () => join(await mkdtemp(join(tmpdir(), "kairos-")), "state.json");

/** Buy on MKT-A whose outcome is UNKNOWN, then save, load and restart the engine. */
async function unknownBuyThenRestart() {
  const h = new Harness();
  h.exchange.script("order-1", [{ type: "ACCEPTED" }, { type: "UNKNOWN" }]);
  const r = await h.enter("MKT-A", T0);
  expect(r.commands).toMatchObject([{ kind: "BUY_IOC", orderId: "order-1", qty: 6, limitCents: 80 }]);
  expect(await h.deliver()).toEqual([["ORDER_ACCEPTED"], ["ORDER_UNKNOWN"]]);

  const file = await tempFile();
  await saveState(h.state, file);
  h.restart(await loadState(file));
  return h;
}

describe("T5 unknown outcomes and restart", () => {
  it("an UNKNOWN buy keeps cash, quota and exposure obligations across save + rebuild, and is not resent", async () => {
    const h = await unknownBuyThenRestart();

    expect(h.state.needsResume).toBe(true);
    expect(h.state.orders["order-1"]).toMatchObject({ status: "UNKNOWN", qty: 6, filledQty: 0 });
    expect(h.state.reservations["order-1"]).toEqual({
      orderId: "order-1",
      ticker: "MKT-A",
      gameId: "GAME-1",
      originalMaxDebitCents: 486,
      remainingCents: 486,
      holdsEntrySlot: true,
    });
    expect(h.state.day).toMatchObject({ cashCents: 50_000, filledBuysToday: 0, grossBuySpendCents: 0 });
    expect(pendingEntrySlots(h.state)).toBe(1);
    expect(exposureCents(h.state)).toBe(486);
    expect(h.state.nextId).toBe(2); // new orders will not reuse order-1
    // Loading sent nothing to the new exchange connection.
    expect(h.exchange.sent).toEqual([]);
  });

  it("recovery blocks new entries everywhere until RESUME, and re-entry on the UNKNOWN contract stays blocked", async () => {
    const h = await unknownBuyThenRestart();

    // Same contract: its arm is consumed and the order is unresolved.
    const sameContract = await h.enter("MKT-A", T0 + 5_000);
    expect(sameContract.commands).toEqual([]);
    expect(reasons(sameContract)).toEqual(["ARM_CONSUMED"]);

    // Any other contract: no silent resume.
    const other = await h.enter("MKT-B", T0 + 6_000);
    expect(other.commands).toEqual([]);
    expect(reasons(other)).toEqual(["CROSSING", "NEEDS_RESUME"]);

    const resume = await h.engine.submit({ kind: "OPERATOR", id: "op-resume", action: "RESUME", atMs: T0 + 7_000 });
    expect(reasons(resume)).toEqual(["RESUMED", "MODE_UNCHANGED"]);
    expect(h.state.needsResume).toBe(false);

    // Even with a freshly armed signal, the one-per-contract guard blocks MKT-A while order-1 is UNKNOWN.
    h.state.signals["MKT-A"] = newSignal();
    const rearmed = await h.enter("MKT-A", T0 + 8_000);
    expect(rearmed.commands).toEqual([]);
    expect(reasons(rearmed)).toEqual(["CROSSING", "ACTIVE_INTENT_OR_POSITION"]);

    // A different contract can now enter, with a new order ID.
    const fresh = await h.enter("MKT-C", T0 + 9_000);
    expect(fresh.commands).toMatchObject([{ kind: "BUY_IOC", orderId: "order-2", ticker: "MKT-C" }]);
    expect(h.exchange.sent.map((c) => c.orderId)).toEqual(["order-2"]); // order-1 never resent
  });

  it("reconciles a partial fill + terminal remainder; a replayed fill changes nothing", async () => {
    const h = await unknownBuyThenRestart();
    h.exchange.respond("order-1", "BUY", [
      { type: "FILL", qty: 2, priceCents: 80, fillId: "fill-1" },
      { type: "TERMINAL", filledQty: 2 },
      { type: "FILL", qty: 2, priceCents: 80, fillId: "fill-1" }, // replay of the same fill
    ]);
    expect(await h.deliver()).toEqual([["FILL_APPLIED"], ["ORDER_TERMINAL", "RESERVATION_RELEASED"], ["DUPLICATE_FILL"]]);

    // Owned quantity, count and ledger moved exactly once: 2 x 80 + 2 fee = 162.
    expect(h.state.positions["MKT-A"]).toMatchObject({
      qty: 2,
      costCents: 160,
      feesCents: 2,
      entryOrderId: "order-1",
      entryQty: 2,
      entryProceedsCents: 158, // B_entry(2) from the stored entry book: 2 x 79
    });
    expect(h.state.day).toMatchObject({ filledBuysToday: 1, cashCents: 49_838, grossBuySpendCents: 162 });
    expect(h.state.orders["order-1"]).toMatchObject({ status: "TERMINAL", filledQty: 2, reportedFilledQty: 2, fillIds: ["fill-1"] });

    // The unused 486 - 162 = 324 was released once and the reservation is gone.
    expect(h.state.reservations).toEqual({});
    const releases = h.state.trace.filter((t) => t.reason === "RESERVATION_RELEASED");
    expect(releases).toHaveLength(1);
    expect(releases[0]!.detail).toMatchObject({ orderId: "order-1", releasedCents: 324, slotReleased: false });

    // Replaying the terminal outcome (same id, then a new id) releases nothing more.
    const terminal: OrderOutcomeEvent = {
      kind: "ORDER_OUTCOME",
      id: "late-terminal",
      orderId: "order-1",
      status: "TERMINAL",
      filledQty: 2,
      receivedAtMs: T0,
    };
    expect(reasons(await h.engine.submit(terminal))).toEqual(["ORDER_TERMINAL"]);
    expect(reasons(await h.engine.submit(terminal))).toEqual(["DUPLICATE_EVENT"]);
    expect(h.state.trace.filter((t) => t.reason === "RESERVATION_RELEASED")).toHaveLength(1);
    expect(h.state.day).toMatchObject({ filledBuysToday: 1, cashCents: 49_838 });
    expect(exposureCents(h.state)).toBe(162);
  });

  it("a TERMINAL that reports fills not yet received keeps that part reserved until they arrive", async () => {
    const h = new Harness();
    await h.enter("MKT-A", T0);
    h.exchange.respond("order-1", "BUY", [{ type: "TERMINAL", filledQty: 3 }]);
    expect(await h.deliver()).toEqual([["ORDER_TERMINAL", "AWAITING_FILLS"]]);
    // 3 missing contracts x 81 = 243 kept, the other 243 released; the slot is still held.
    expect(h.state.reservations["order-1"]).toMatchObject({ remainingCents: 243, holdsEntrySlot: true });
    expect(h.state.day.filledBuysToday).toBe(0);

    h.exchange.respond("order-1", "BUY", [{ type: "FILL", qty: 3, priceCents: 80 }]);
    expect(await h.deliver()).toEqual([["FILL_APPLIED", "RESERVATION_RELEASED"]]);
    expect(h.state.reservations).toEqual({});
    expect(h.state.day).toMatchObject({ filledBuysToday: 1, cashCents: 50_000 - 243, grossBuySpendCents: 243 });
    expect(h.state.positions["MKT-A"]).toMatchObject({ qty: 3, costCents: 240, feesCents: 3 });
  });

  it("an acknowledgement alone is not a fill", async () => {
    const h = new Harness();
    h.exchange.script("order-1", [{ type: "ACCEPTED" }]);
    await h.enter("MKT-A", T0);
    await h.deliver();
    expect(h.state.orders["order-1"]?.status).toBe("ACCEPTED");
    expect(h.state.positions).toEqual({});
    expect(h.state.day).toMatchObject({ filledBuysToday: 0, cashCents: 50_000 });
    expect(h.state.reservations["order-1"]).toMatchObject({ remainingCents: 486, holdsEntrySlot: true });
  });

  it("rejects fills for unknown orders, the wrong side, or beyond the order quantity", async () => {
    const h = new Harness();
    await h.enter("MKT-A", T0); // order-1, qty 6
    h.exchange.respond("order-9", "BUY", [{ type: "FILL", qty: 1, priceCents: 80 }]);
    h.exchange.respond("order-1", "SELL", [{ type: "FILL", qty: 1, priceCents: 80 }]);
    h.exchange.respond("order-1", "BUY", [
      { type: "FILL", qty: 5, priceCents: 80 },
      { type: "FILL", qty: 2, priceCents: 80 }, // 5 + 2 > 6
    ]);
    expect(await h.deliver()).toEqual([["FILL_UNKNOWN_ORDER"], ["FILL_WRONG_SIDE"], ["FILL_APPLIED"], ["OVERFILL"]]);
    expect(h.state.positions["MKT-A"]?.qty).toBe(5);
    expect(h.state.day.cashCents).toBe(50_000 - 405);
  });

  it("an UNKNOWN or ACCEPTED report after TERMINAL is ignored", async () => {
    const h = new Harness();
    h.exchange.script("order-1", [{ type: "TERMINAL", filledQty: 0 }, { type: "UNKNOWN" }, { type: "ACCEPTED" }]);
    await h.enter("MKT-A", T0);
    expect(await h.deliver()).toEqual([["ORDER_TERMINAL", "RESERVATION_RELEASED"], ["OUTCOME_IGNORED"], ["OUTCOME_IGNORED"]]);
    expect(h.state.orders["order-1"]?.status).toBe("TERMINAL");
  });

  it("rejects a state file with the wrong schema version", async () => {
    const h = new Harness();
    const file = await tempFile();
    await saveState({ ...h.state, schemaVersion: 2 as 1 }, file);
    await expect(loadState(file)).rejects.toThrow(/schemaVersion/);
  });

  it("an UNKNOWN exit blocks duplicate sells; after reconciliation the remainder is sold once", async () => {
    const h = new Harness();
    await h.openPosition("MKT-A", T0);
    h.exchange.script("order-2", [{ type: "UNKNOWN" }]);
    h.clock.set(T0 + 1_000);
    const sell = await h.engine.submit(h.makeBook([[78, 10]], undefined, { at: T0 + 1_000 }));
    expect(sell.commands).toMatchObject([{ kind: "SELL_IOC", orderId: "order-2", qty: 6 }]);
    expect(await h.deliver()).toEqual([["ORDER_UNKNOWN", "EXIT_BLOCKED_UNKNOWN", "EXIT_ALERT"]]);

    h.clock.set(T0 + 1_500);
    const blocked = await h.engine.submit(h.makeBook([[70, 10]], undefined, { at: T0 + 1_500 }));
    expect(blocked.commands).toEqual([]);
    expect(reasons(blocked)).toEqual(["EXIT_BLOCKED_UNKNOWN"]);

    // Reconcile: 2 were sold, then TERMINAL. The 4 still owned may be sold after the 2 s wait.
    h.clock.set(T0 + 2_000);
    h.exchange.respond("order-2", "SELL", [
      { type: "FILL", qty: 2, priceCents: 76 },
      { type: "TERMINAL", filledQty: 2 },
    ]);
    expect(await h.deliver()).toEqual([
      ["FILL_APPLIED", "EXIT_BLOCKED_UNKNOWN"],
      ["ORDER_TERMINAL", "EXIT_RETRY_WAIT"],
    ]);
    expect(h.state.positions["MKT-A"]?.qty).toBe(4);

    h.clock.set(T0 + 4_000);
    const next = await h.engine.submit(h.makeBook([[78, 10]], undefined, { at: T0 + 4_000 }));
    expect(next.commands).toMatchObject([{ kind: "SELL_IOC", orderId: "order-3", qty: 4, limitCents: 76 }]);
    h.clock.set(T0 + 4_100);
    const again = await h.engine.submit(h.makeBook([[78, 10]], undefined, { at: T0 + 4_100 }));
    expect(again.commands).toEqual([]);
    expect(h.exchange.sent.filter((c) => c.kind === "SELL_IOC").map((c) => [c.orderId, c.qty])).toEqual([
      ["order-2", 6],
      ["order-3", 4],
    ]);
  });

  it("TERMINAL reporting fewer fills than applied keeps the applied fills and flags a mismatch", async () => {
    const h = new Harness();
    await h.enter("MKT-A", T0);
    h.exchange.respond("order-1", "BUY", [
      { type: "FILL", qty: 3, priceCents: 80 },
      { type: "TERMINAL", filledQty: 2 },
    ]);
    expect(await h.deliver()).toEqual([["FILL_APPLIED"], ["ORDER_TERMINAL", "TERMINAL_FILL_MISMATCH", "RESERVATION_RELEASED"]]);
    expect(h.state.positions["MKT-A"]?.qty).toBe(3);
    expect(h.state.day.cashCents).toBe(50_000 - 243);
  });
});

describe("write-ahead persistence", () => {
  it("beforeSend runs after the order and reservation are recorded and before the exchange sees the order", async () => {
    const seen: string[] = [];
    const h: Harness = new Harness(
      {},
      {
        beforeSend: (state) => {
          seen.push(`${state.orders["order-1"]?.status} res=${state.reservations["order-1"]?.remainingCents} sent=${h.exchange.sent.length}`);
        },
      },
    );
    await h.enter("MKT-A", T0);
    expect(seen).toEqual(["SENDING res=486 sent=0"]);
    expect(h.exchange.sent).toHaveLength(1);
  });

  it("if beforeSend fails, nothing is sent", async () => {
    const h = new Harness({}, { beforeSend: () => Promise.reject(new Error("disk full")) });
    await expect(h.enter("MKT-A", T0)).rejects.toThrow("disk full");
    expect(h.exchange.sent).toEqual([]);
    expect(h.state.reservations["order-1"]?.remainingCents).toBe(486); // still held, never released on a guess
  });

  it("crash during send: the reloaded order is UNKNOWN, keeps reservation and slot, is not resent, blocks re-entry", async () => {
    const file = await tempFile();
    const crashing = { send: () => Promise.reject(new Error("crash during send")) };
    const h = new Harness({}, { adapter: crashing, beforeSend: (state) => saveState(state, file) });
    await expect(h.enter("MKT-A", T0)).rejects.toThrow("crash during send");

    // The process dies here; the old engine is discarded and a new one loads the file.
    h.restart(await loadState(file));
    expect(h.state.orders["order-1"]).toMatchObject({ status: "UNKNOWN", qty: 6 });
    expect(h.state.reservations["order-1"]).toMatchObject({ remainingCents: 486, holdsEntrySlot: true });
    expect(pendingEntrySlots(h.state)).toBe(1);
    expect(h.state.needsResume).toBe(true);
    expect(h.exchange.sent).toEqual([]);

    await h.engine.submit({ kind: "OPERATOR", id: "op-resume", action: "RESUME", atMs: T0 + 1_000 });
    h.state.signals["MKT-A"] = newSignal(); // even with a fresh arm
    const retry = await h.enter("MKT-A", T0 + 2_000);
    expect(reasons(retry)).toEqual(["CROSSING", "ACTIVE_INTENT_OR_POSITION"]);
    expect(h.exchange.sent).toEqual([]);
  });
});
