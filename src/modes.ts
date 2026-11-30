// Modes, operator actions and the loss halt. The rules are data (MODE_RULES, TRANSITIONS) so the
// whole policy can be read in one place; the functions below only apply it.

import type { EngineCtx } from "./context.js";
import { limitsFor } from "./config.js";
import type { Cents, Command, Mode, OperatorActionEvent, OperatorActionKind, Order } from "./types.js";

export interface ModeRules {
  newEntries: boolean; // may submit new guarded buys
  evaluateExits: boolean; // stop is checked and may latch (state only, not a write)
  sells: boolean; // may send protective IOC sells
  cancels: boolean; // may send CANCEL for existing orders
  applyReports: true; // fills/outcomes for already-sent orders are always applied (they describe the past)
}

/**
 * From the brief (page 3):
 *  LIVE      guarded buys and verified exits.
 *  EXIT_ONLY blocks buys, cancels/reconciles pending buys, continues approved exits.
 *  OFF       no production-write commands, including cancellation.
 *  DEMO      separate ledger, no crossing into production management (no production writes).
 *  STOPPING  only cancellation/reconciliation of existing orders; never a new buy or sell.
 * Where the brief is silent we keep evaluating (and latching) exits in every mode: a latch is
 * state, not a write, and it means a position past its stop is sold as soon as selling is allowed.
 */
export const MODE_RULES: Readonly<Record<Mode, ModeRules>> = {
  LIVE: { newEntries: true, evaluateExits: true, sells: true, cancels: true, applyReports: true },
  EXIT_ONLY: { newEntries: false, evaluateExits: true, sells: true, cancels: true, applyReports: true },
  OFF: { newEntries: false, evaluateExits: true, sells: false, cancels: false, applyReports: true },
  DEMO: { newEntries: false, evaluateExits: true, sells: false, cancels: false, applyReports: true },
  STOPPING: { newEntries: false, evaluateExits: true, sells: false, cancels: true, applyReports: true },
};

/**
 * Operator transitions. A missing entry means the action is rejected in that mode.
 * Same-mode entries are accepted no-ops (traced MODE_UNCHANGED).
 *  PAUSE:  LIVE -> EXIT_ONLY; idempotent in EXIT_ONLY; OFF/STOPPING unchanged; DEMO unchanged
 *          (Pause in DEMO cannot activate production management).
 *  START:  OFF -> LIVE (-> EXIT_ONLY instead while risk-halted; see startTarget).
 *  STOP:   LIVE/EXIT_ONLY -> STOPPING (cancels open orders), then OFF once none are open.
 *          From OFF/DEMO it is rejected: STOPPING may send cancels, a write those modes must not gain.
 *  RESUME: clears needsResume in any mode; EXIT_ONLY -> LIVE only if not risk-halted.
 */
export const TRANSITIONS: Readonly<Record<OperatorActionKind, Partial<Record<Mode, Mode>>>> = {
  PAUSE: { LIVE: "EXIT_ONLY", EXIT_ONLY: "EXIT_ONLY", OFF: "OFF", STOPPING: "STOPPING", DEMO: "DEMO" },
  START: { OFF: "LIVE" },
  STOP: { LIVE: "STOPPING", EXIT_ONLY: "STOPPING", STOPPING: "STOPPING" },
  RESUME: { LIVE: "LIVE", EXIT_ONLY: "LIVE", OFF: "OFF", DEMO: "DEMO", STOPPING: "STOPPING" },
};

export function onOperatorAction(ctx: EngineCtx, ev: OperatorActionEvent): void {
  const { state } = ctx;
  const actor = ev.actor ?? "operator";
  const from = state.mode;
  let to = TRANSITIONS[ev.action][from];
  if (to === undefined) {
    return ctx.note("BLOCK", "MODE_TRANSITION_REJECTED", { eventId: ev.id, detail: { action: ev.action, from, actor } });
  }
  // A risk halt never lets an operator action re-enable buying.
  if (state.riskHalted && to === "LIVE") to = "EXIT_ONLY";

  if (ev.action === "RESUME") {
    state.needsResume = false;
    ctx.note("STATE", "RESUMED", { eventId: ev.id, detail: { actor, riskHalted: state.riskHalted } });
  }
  setMode(ctx, to, actor, ev.action, ev.id);
}

/** Change mode (or trace that it stayed), then perform what entering the mode requires. */
export function setMode(ctx: EngineCtx, to: Mode, actor: string, cause: string, eventId?: string): void {
  const { state } = ctx;
  const from = state.mode;
  const base = eventId ? { eventId } : {};
  if (from === to) {
    ctx.note("STATE", "MODE_UNCHANGED", { ...base, detail: { from, to, actor, cause } });
    return;
  }
  state.mode = to;
  ctx.note("STATE", "MODE_CHANGED", { ...base, detail: { from, to, actor, cause } });
  if (to === "EXIT_ONLY") cancelOpenOrders(ctx, (o) => o.side === "BUY");
  if (to === "STOPPING") {
    cancelOpenOrders(ctx, () => true);
    finishStoppingIfIdle(ctx);
  }
}

/** STOPPING becomes OFF once no order is still open (not TERMINAL). */
export function finishStoppingIfIdle(ctx: EngineCtx): void {
  if (ctx.state.mode !== "STOPPING") return;
  if (Object.values(ctx.state.orders).some(isOpen)) return;
  setMode(ctx, "OFF", "engine", "STOP_COMPLETE");
}

const isOpen = (o: Order) => o.status !== "TERMINAL";

/** Send one CANCEL per matching open order (never twice for the same order). */
function cancelOpenOrders(ctx: EngineCtx, match: (o: Order) => boolean): void {
  if (!MODE_RULES[ctx.state.mode].cancels) return;
  for (const order of Object.values(ctx.state.orders)) {
    if (!isOpen(order) || !match(order) || order.cancelRequestedAtMs !== null) continue;
    order.cancelRequestedAtMs = ctx.now;
    const command: Command = { kind: "CANCEL", orderId: order.orderId, ticker: order.ticker };
    ctx.emit(command);
    ctx.note("COMMAND", "CANCEL_SENT", {
      ticker: order.ticker,
      command,
      detail: { orderId: order.orderId, side: order.side, status: order.status },
    });
  }
}

/** Daily loss = max(0, E0 + F - C - L). Missing L counts as 0 (nothing assumed recoverable). */
export function dailyLoss(ctx: EngineCtx): { loss: Cents; E0: Cents; F: Cents; C: Cents; L: Cents } {
  const day = ctx.state.day;
  const E0 = day.openingEquityE0Cents;
  const F = day.externalFlowsCents;
  const C = day.cashCents;
  const L = day.liquidationValueCents ?? 0;
  return { loss: Math.max(0, E0 + F - C - L), E0, F, C, L };
}

/**
 * Loss >= 5% of E0 (equality triggers) latches riskHalted for the rest of the day. Only LIVE
 * changes mode (to EXIT_ONLY); OFF/DEMO/STOPPING keep their mode so they gain no write
 * permission. Positions are not sold because of the halt; only already-triggered exits sell.
 */
export function checkLossHalt(ctx: EngineCtx): void {
  const { state } = ctx;
  if (state.riskHalted) return;
  const terms = dailyLoss(ctx);
  const threshold = limitsFor(state.day.openingCashDCents, state.day.openingEquityE0Cents).lossHaltCents;
  if (terms.loss < threshold) return;
  state.riskHalted = true;
  ctx.note("STATE", "LOSS_HALT", { detail: { ...terms, thresholdCents: threshold, mode: state.mode } });
  if (state.mode === "LIVE") setMode(ctx, "EXIT_ONLY", "risk", "LOSS_HALT");
}
