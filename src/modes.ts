// Modes, operator actions, the loss halt and its next-day reset. The rules are data
// (MODE_RULES, TRANSITIONS) so the whole policy can be read in one place; the functions below
// only apply it.

import type { EngineCtx } from "./context.js";
import { limitsFor } from "./config.js";
import { resetArms } from "./signal.js";
import { exposureCents } from "./sizing.js";
import type { Command, Mode, OperatorActionEvent, OperatorActionKind, Order } from "./types.js";
import { lossTerms } from "./valuation.js";

export interface ModeRules {
  newEntries: boolean; // may submit new guarded buys
  evaluateExits: boolean; // stop is checked and may latch (state only, not a write)
  sells: boolean; // may send protective IOC sells
  cancels: boolean; // may send CANCEL for existing orders
  applyReports: true; // fills/outcomes for already-sent orders are always applied (they describe the past)
}

/**
 * From the brief (page 3) and Scenario 1 (section 4):
 *  LIVE      guarded buys and verified exits.
 *  EXIT_ONLY blocks buys, cancels/reconciles pending buys, continues approved exits.
 *  OFF       no production-write commands, including cancellation.
 *  DEMO      separate ledger, no crossing into production management (no production writes).
 *  STOPPING  only cancellation/reconciliation of existing orders; never a new buy or sell.
 * Exits are evaluated (and may latch) in every mode: a latch is state, not a write, and Scenario 1
 * keeps an exit intent through OFF/STOPPING ("suspends execution without deleting it").
 */
export const MODE_RULES: Readonly<Record<Mode, ModeRules>> = {
  LIVE: { newEntries: true, evaluateExits: true, sells: true, cancels: true, applyReports: true },
  EXIT_ONLY: { newEntries: false, evaluateExits: true, sells: true, cancels: true, applyReports: true },
  OFF: { newEntries: false, evaluateExits: true, sells: false, cancels: false, applyReports: true },
  DEMO: { newEntries: false, evaluateExits: true, sells: false, cancels: false, applyReports: true },
  STOPPING: { newEntries: false, evaluateExits: true, sells: false, cancels: true, applyReports: true },
};

/**
 * Operator transitions. A missing entry means the action is rejected in that mode (traced, never
 * thrown). Same-mode entries are accepted no-ops (MODE_UNCHANGED).
 *  PAUSE:  LIVE -> EXIT_ONLY; idempotent in EXIT_ONLY. Rejected in OFF/STOPPING/DEMO, which stay
 *          unchanged (brief: "leaves OFF/STOPPING unchanged"; Scenario 1: "disable or reject it").
 *  START:  OFF or DEMO -> LIVE ("Enable LIVE"). Fails while risk-halted.
 *  STOP:   LIVE/EXIT_ONLY -> STOPPING (cancels open orders), then OFF once all are reconciled.
 *          Rejected from OFF/DEMO: STOPPING sends cancels, a write those modes must not gain.
 *  RESUME: clears needsResume; EXIT_ONLY -> LIVE. Fails while risk-halted.
 *  DEMO:   -> DEMO only with no live positions or unresolved live orders (Scenario 1 section 4).
 *  CLEAR_RISK_HALT: no mode change; see clearRiskHalt.
 */
export const TRANSITIONS: Readonly<Record<OperatorActionKind, Partial<Record<Mode, Mode>>>> = {
  PAUSE: { LIVE: "EXIT_ONLY", EXIT_ONLY: "EXIT_ONLY" },
  START: { OFF: "LIVE", DEMO: "LIVE" },
  STOP: { LIVE: "STOPPING", EXIT_ONLY: "STOPPING", STOPPING: "STOPPING" },
  RESUME: { LIVE: "LIVE", EXIT_ONLY: "LIVE", OFF: "OFF", DEMO: "DEMO", STOPPING: "STOPPING" },
  DEMO: { OFF: "DEMO", LIVE: "DEMO", EXIT_ONLY: "DEMO", DEMO: "DEMO" },
  CLEAR_RISK_HALT: { LIVE: "LIVE", EXIT_ONLY: "EXIT_ONLY", OFF: "OFF", DEMO: "DEMO", STOPPING: "STOPPING" },
};

export function onOperatorAction(ctx: EngineCtx, ev: OperatorActionEvent): void {
  const { state } = ctx;
  const actor = ev.actor ?? "operator";
  const from = state.mode;
  const reject = (why: string) =>
    ctx.note("BLOCK", "MODE_TRANSITION_REJECTED", { eventId: ev.id, detail: { action: ev.action, from, actor, why } });

  if (ev.action === "CLEAR_RISK_HALT") return clearRiskHalt(ctx, ev, actor);
  const to = TRANSITIONS[ev.action][from];
  if (to === undefined) return reject(`not allowed from ${from}`);
  // A risk halt is never cleared or bypassed by START/RESUME (same day: nothing clears it).
  if (state.riskHalted && (ev.action === "START" || ev.action === "RESUME")) return reject("RISK_HALTED");
  if (ev.action === "DEMO" && from !== "DEMO" && hasLiveExposure(ctx)) return reject("LIVE_POSITIONS_OR_ORDERS");

  if (ev.action === "RESUME") {
    state.needsResume = false;
    ctx.note("STATE", "RESUMED", { eventId: ev.id, detail: { actor } });
  }
  setMode(ctx, to, actor, ev.action, ev.id);
  // Pause and Stop reset entry arming (Scenario 1); a repeated Pause in EXIT_ONLY is a no-op.
  if ((ev.action === "PAUSE" || ev.action === "STOP") && from !== to) resetArms(ctx, ev.action);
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

/** STOPPING becomes OFF only once every order is terminal and all reported fills are applied. */
export function finishStoppingIfIdle(ctx: EngineCtx): void {
  if (ctx.state.mode !== "STOPPING") return;
  if (Object.values(ctx.state.orders).some(isUnresolved)) return;
  setMode(ctx, "OFF", "engine", "STOP_COMPLETE");
}

const isOpen = (o: Order) => o.status !== "TERMINAL";
/** Open, UNKNOWN, or TERMINAL but still waiting for reported fills. */
const isUnresolved = (o: Order) => isOpen(o) || (o.reportedFilledQty ?? o.filledQty) > o.filledQty;

function hasLiveExposure(ctx: EngineCtx): boolean {
  const { state } = ctx;
  return Object.values(state.positions).some((p) => p.qty > 0) || Object.values(state.orders).some(isUnresolved);
}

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

/**
 * Loss >= 5% of E0 (equality triggers) latches riskHalted. Only a verified loss counts: no valid
 * baseline or DATA_HALT means the loss is not computed from invented values. Only LIVE changes
 * mode (to EXIT_ONLY); OFF/DEMO/STOPPING keep their mode so they gain no write permission.
 * Positions are not sold because of the halt; only already-triggered exits sell.
 */
export function checkLossHalt(ctx: EngineCtx): void {
  const { state, profile } = ctx;
  if (state.riskHalted) return;
  const terms = lossTerms(state, ctx.now, profile);
  if (terms === null) return;
  const threshold = limitsFor(state.day.openingCashDCents, state.day.openingEquityE0Cents).lossHaltCents;
  if (terms.loss < threshold) return;
  state.riskHalted = true;
  state.riskHaltedDay = state.day.localDay;
  ctx.note("STATE", "LOSS_HALT", { detail: { ...terms, thresholdCents: threshold, mode: state.mode, localDay: state.day.localDay } });
  if (state.mode === "LIVE") setMode(ctx, "EXIT_ONLY", "risk", "LOSS_HALT");
}

/**
 * CLEAR_RISK_HALT (Scenario 1 section 3A): never on the local day of the halt. On a later day it
 * succeeds only with a valid day baseline, no unresolved/UNKNOWN orders, a verified current loss
 * below the threshold, and exposure within the total and every per-game cap. The mode is not
 * changed (RESUME is still needed for LIVE); the earlier LOSS_HALT stays in the trace.
 */
function clearRiskHalt(ctx: EngineCtx, ev: OperatorActionEvent, actor: string): void {
  const { state, profile } = ctx;
  const limits = limitsFor(state.day.openingCashDCents, state.day.openingEquityE0Cents);
  const terms = lossTerms(state, ctx.now, profile);
  const games = new Set(Object.values(state.positions).map((p) => p.gameId));
  for (const r of Object.values(state.reservations)) games.add(r.gameId);
  const gameOver = [...games].find((g) => exposureCents(state, g) > limits.perGameExposureCapCents);

  let why: string | null = null;
  if (!state.riskHalted) why = "NOT_HALTED";
  else if (state.riskHaltedDay === state.day.localDay) why = "SAME_LOCAL_DAY";
  else if (!state.day.baselineVerified) why = "NO_VALID_BASELINE";
  else if (Object.values(state.orders).some(isUnresolved)) why = "UNRESOLVED_ORDERS";
  else if (terms === null) why = "DATA_HALT";
  else if (terms.loss >= limits.lossHaltCents) why = "LOSS_AT_OR_ABOVE_THRESHOLD";
  else if (exposureCents(state) > limits.totalExposureCapCents || gameOver !== undefined) why = "EXPOSURE_ABOVE_CAP";

  if (why !== null) {
    ctx.note("BLOCK", "RISK_HALT_CLEAR_REJECTED", {
      eventId: ev.id,
      detail: { actor, why, haltedDay: state.riskHaltedDay, localDay: state.day.localDay },
    });
    return;
  }
  const haltedDay = state.riskHaltedDay;
  state.riskHalted = false;
  state.riskHaltedDay = null;
  ctx.note("STATE", "RISK_HALT_CLEARED", {
    eventId: ev.id,
    detail: { actor, haltedDay, localDay: state.day.localDay, loss: terms!.loss, lossHaltCents: limits.lossHaltCents },
  });
}
