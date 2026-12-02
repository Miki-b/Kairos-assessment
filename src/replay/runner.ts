// Drives the real engine from a fixture, the way production would: every event goes through
// engine.submit() with a write-ahead beforeSend that saves the state file, and the scripted mock
// exchange's answers are delivered back through submit() after each step. No wall clock.

import { TestClock } from "../clock.js";
import { Engine } from "../engine.js";
import { MockExchange } from "../exchange/mock-exchange.js";
import { loadState, saveState } from "../persistence.js";
import { createInitialState } from "../state.js";
import { localDay } from "../day.js";
import type { EngineEvent, EngineState } from "../types.js";
import { type Fixture, type FixtureStep, toMs } from "./fixture.js";

export interface ReplayResult {
  state: EngineState;
  finalAtMs: number;
}

export async function runFixture(fixture: Fixture, statePath: string): Promise<ReplayResult> {
  const firstAt = fixture.steps.length > 0 ? toMs(fixture.steps[0]!.at) : 0;
  const clock = new TestClock(firstAt);
  const exchange = new MockExchange(clock); // the "outside world": survives engine restarts
  const cfg = fixture.config ?? {};
  const state = createInitialState({
    localDay: cfg.localDay ?? localDay(firstAt, cfg.timezone ?? "UTC"),
    ...(cfg.timezone !== undefined ? { timezone: cfg.timezone } : {}),
    ...(cfg.openingCashDCents !== undefined ? { openingCashDCents: cfg.openingCashDCents } : {}),
    ...(cfg.openingEquityE0Cents !== undefined ? { openingEquityE0Cents: cfg.openingEquityE0Cents } : {}),
    ...(cfg.cashCents !== undefined ? { cashCents: cfg.cashCents } : {}),
    ...(cfg.mode !== undefined ? { mode: cfg.mode } : {}),
  });
  const makeEngine = (s: EngineState) =>
    new Engine(clock, s, { adapter: exchange, beforeSend: (st) => saveState(st, statePath) });

  let engine = makeEngine(state);
  const seqs: Record<string, number> = {};
  const nextSeq = (stream: string) => (seqs[stream] = Math.max(seqs[stream] ?? 0, engine.state.lastSeq[stream] ?? 0) + 1);

  for (const [i, step] of fixture.steps.entries()) {
    clock.set(toMs(step.at));
    if (step.type === "SCRIPT") {
      exchange.scriptNextOnTicker(step.ticker, step.respond);
      continue;
    }
    if (step.type === "RESTART") {
      await saveState(engine.state, statePath);
      engine = makeEngine(await loadState(statePath)); // old engine discarded; nothing resent
      engine.recover(); // arming resets, unresolved orders traced
      continue;
    }
    await engine.submit(toEvent(step, i, clock.now(), nextSeq));
    await exchange.deliverAll(engine);
  }
  await saveState(engine.state, statePath);
  return { state: engine.state, finalAtMs: clock.now() };
}

function toEvent(step: Exclude<FixtureStep, { type: "SCRIPT" | "RESTART" }>, i: number, at: number, nextSeq: (s: string) => number): EngineEvent {
  const id = (prefix: string, given?: string) => given ?? `${prefix}-${i}`;
  const exec = (t?: string | number) => (t === undefined ? at : toMs(t));
  switch (step.type) {
    case "TRADE":
      return {
        kind: "TRADE",
        id: id("trade", step.id),
        ticker: step.ticker,
        gameId: step.gameId,
        seq: step.seq ?? nextSeq(`TRADE:${step.ticker}`),
        executedAtMs: exec(step.executedAt),
        receivedAtMs: at,
        priceCents: step.priceCents,
      };
    case "BOOK":
      return {
        kind: "BOOK",
        id: id("book", step.id),
        ticker: step.ticker,
        seq: step.seq ?? nextSeq(`BOOK:${step.ticker}`),
        executedAtMs: exec(step.executedAt),
        receivedAtMs: at,
        yesBids: step.yesBids,
        noBids: step.noBids,
      };
    case "FILL":
      return {
        kind: "FILL",
        fillId: step.fillId ?? `fill-${i}`,
        orderId: step.orderId,
        side: step.side,
        qty: step.qty,
        priceCents: step.priceCents,
        feeCents: step.feeCents ?? step.qty,
        executedAtMs: exec(step.executedAt),
        receivedAtMs: at,
      };
    case "TERMINAL":
      return { kind: "ORDER_OUTCOME", id: id("terminal", step.id), orderId: step.orderId, status: "TERMINAL", filledQty: step.filledQty, receivedAtMs: at };
    case "UNKNOWN":
    case "ACCEPTED":
      return { kind: "ORDER_OUTCOME", id: id(step.type.toLowerCase(), step.id), orderId: step.orderId, status: step.type, receivedAtMs: at };
    case "EXTERNAL_FLOW":
      return { kind: "EXTERNAL_FLOW", id: id("flow", step.id), amountCents: step.amountCents, atMs: at };
    case "VALUATION":
      return { kind: "VALUATION", id: id("valuation", step.id), liquidationValueCents: step.liquidationValueCents, atMs: at };
    case "START":
    case "PAUSE":
    case "RESUME":
    case "STOP":
    case "DEMO":
    case "CLEAR_RISK_HALT":
      return {
        kind: "OPERATOR",
        id: id(step.type.toLowerCase(), step.id),
        action: step.type,
        ...(step.actor !== undefined ? { actor: step.actor } : {}),
        atMs: at,
      };
  }
}
