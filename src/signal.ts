// Entry signal, per ticker. Pure: takes the current SignalState and an accepted trade, returns
// the next SignalState and what happened. The engine decides what to do with a CROSSING.
//
// Lifecycle:  (no arm) --low <= 79--> ARMED --crossing within window--> consumed
//             consumed --skip/failed/closed--> cooldown --60s, then new low--> ARMED again

import type { EngineCtx } from "./context.js";
import type { Ms, SignalState, Ticker, TradeEvent } from "./types.js";

export interface SignalParams {
  armPriceCents: number; // <= this arms
  crossPriceCents: number; // previous < this and current >= this is a crossing
  armWindowMs: Ms;
}

export type SignalReason =
  | "ARMED" // low trade armed the ticker
  | "ARM_RENEWED" // newer low extended a live, unconsumed arm
  | "IN_COOLDOWN" // low ignored: cooldown still running
  | "ARM_CONSUMED" // low or crossing ignored: this arm was already used
  | "NOT_ARMED" // crossing without an arm
  | "ARM_EXPIRED" // crossing after the arm window
  | "CROSSING"; // valid crossing: the engine should attempt an entry

export interface SignalStep {
  next: SignalState;
  reason: SignalReason | null; // null = nothing noteworthy (e.g. a high trade, no crossing)
}

export function newSignal(): SignalState {
  return {
    lastTradePriceCents: null,
    armedUntilMs: null,
    armedByTradeId: null,
    consumed: false,
    cooldownUntilMs: null,
  };
}

export function applyTrade(sig: SignalState, trade: TradeEvent, p: SignalParams): SignalStep {
  const t = trade.executedAtMs;
  const price = trade.priceCents;
  const prev = sig.lastTradePriceCents;
  const next: SignalState = { ...sig, lastTradePriceCents: price };

  if (price <= p.armPriceCents) {
    if (sig.cooldownUntilMs !== null && t < sig.cooldownUntilMs) {
      return { next, reason: "IN_COOLDOWN" };
    }
    // Consumed with no cooldown yet = an entry is still in flight / held. Only a finished
    // cooldown (started by a skip, failed attempt or closed position) allows a fresh arm.
    if (sig.consumed && sig.cooldownUntilMs === null) {
      return { next, reason: "ARM_CONSUMED" };
    }
    const renewing = !sig.consumed && sig.armedUntilMs !== null && t <= sig.armedUntilMs;
    return {
      next: {
        ...next,
        armedUntilMs: t + p.armWindowMs,
        armedByTradeId: trade.id,
        consumed: false,
        cooldownUntilMs: null,
      },
      reason: renewing ? "ARM_RENEWED" : "ARMED",
    };
  }

  // The first trade ever seen (prev === null) can't cross, so a high startup price never triggers.
  const crossing = prev !== null && prev < p.crossPriceCents && price >= p.crossPriceCents;
  if (!crossing) return { next, reason: null };

  if (sig.consumed) return { next, reason: "ARM_CONSUMED" };
  if (sig.armedUntilMs === null) return { next, reason: "NOT_ARMED" };
  if (t > sig.armedUntilMs) {
    return { next: { ...next, armedUntilMs: null, armedByTradeId: null }, reason: "ARM_EXPIRED" };
  }
  // Inclusive window: a crossing exactly at armedUntilMs is valid.
  return { next: { ...next, consumed: true }, reason: "CROSSING" };
}

/** After a skip, confirmed unsuccessful attempt or closed position. Requires a new low afterwards. */
export function startCooldown(sig: SignalState, nowMs: Ms, cooldownMs: Ms): SignalState {
  return { ...sig, consumed: true, cooldownUntilMs: nowMs + cooldownMs };
}

/**
 * Reset entry arming (restart, pause, stop, day rollover, stale data). Clears the arm and the
 * previous trade price, so fresh qualifying events are needed. Never touches cooldowns, consumed
 * attempts, orders, positions, exits or risk flags.
 */
export function resetArms(ctx: EngineCtx, cause: string, onlyTicker?: Ticker): void {
  const reset: string[] = [];
  for (const [ticker, sig] of Object.entries(ctx.state.signals)) {
    if (onlyTicker !== undefined && ticker !== onlyTicker) continue;
    if (sig.armedUntilMs !== null && !sig.consumed) reset.push(ticker); // live, unused arms only
    ctx.state.signals[ticker] = { ...sig, armedUntilMs: null, armedByTradeId: null, lastTradePriceCents: null };
  }
  if (reset.length === 0) return;
  ctx.note("SIGNAL", "ARM_RESET", {
    ...(onlyTicker !== undefined ? { ticker: onlyTicker } : {}),
    detail: { cause, tickers: reset.join(",") },
  });
}
