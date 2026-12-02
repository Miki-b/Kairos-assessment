// Fills and order outcomes: turns exchange reports into owned positions, counts and ledger
// moves, and releases reservations only when the unused part is confirmed.

import { grossProceeds } from "./book.js";
import type { EngineCtx } from "./context.js";
import { ledgerFor, localDay } from "./day.js";
import { newSignal, startCooldown } from "./signal.js";
import type { FillEvent, Order, OrderOutcomeEvent } from "./types.js";

export function onFill(ctx: EngineCtx, fill: FillEvent): void {
  const { state } = ctx;
  const base = { eventId: fill.fillId };
  const validQty = Number.isInteger(fill.qty) && fill.qty > 0;
  const validPrice = Number.isInteger(fill.priceCents) && fill.priceCents >= 1 && fill.priceCents <= 99;
  const validFee = Number.isInteger(fill.feeCents) && fill.feeCents >= 0;
  if (!validQty || !validPrice || !validFee) {
    return ctx.note("IGNORE", "FILL_INVALID", { ...base, detail: { qty: fill.qty, priceCents: fill.priceCents, feeCents: fill.feeCents } });
  }
  const order = state.orders[fill.orderId];
  if (!order) return ctx.note("IGNORE", "FILL_UNKNOWN_ORDER", { ...base, detail: { orderId: fill.orderId } });
  const withTicker = { ...base, ticker: order.ticker };
  if (order.side !== fill.side) {
    return ctx.note("IGNORE", "FILL_WRONG_SIDE", { ...withTicker, detail: { orderSide: order.side, fillSide: fill.side } });
  }
  if (order.filledQty + fill.qty > order.qty) {
    return ctx.note("IGNORE", "OVERFILL", {
      ...withTicker,
      detail: { orderQty: order.qty, alreadyFilled: order.filledQty, fillQty: fill.qty },
    });
  }
  if (order.side === "SELL") {
    const owned = state.positions[order.ticker]?.qty ?? 0;
    if (fill.qty > owned) {
      return ctx.note("IGNORE", "FILL_EXCEEDS_POSITION", { ...withTicker, detail: { ownedQty: owned, fillQty: fill.qty } });
    }
  }

  // Common bookkeeping for an applied fill.
  state.seenFillIds[fill.fillId] = true;
  state.lastPositionChangeAtMs = ctx.now; // any earlier valuation no longer describes the holdings
  const firstFill = order.filledQty === 0;
  order.filledQty += fill.qty;
  order.filledNotionalCents += fill.qty * fill.priceCents;
  order.feesCents += fill.feeCents;
  order.fillIds.push(fill.fillId);
  if (order.status === "SENDING") order.status = "ACCEPTED"; // a fill proves the exchange has it

  if (order.side === "BUY") applyBuyFill(ctx, order, fill, firstFill);
  else applySellFill(ctx, order, fill);
}

/**
 * Buy fill. Dated ledger (Scenario 1, section 3): the debit goes to the local day of the fill's
 * EXECUTION time, so a late report for an earlier day corrects that day's ledger. The buy count
 * goes on the order's earliest actual fill date. Cash is a running balance and moves now.
 */
function applyBuyFill(ctx: EngineCtx, order: Order, fill: FillEvent, firstFill: boolean): void {
  const { state } = ctx;
  const notional = fill.qty * fill.priceCents;
  const debit = notional + fill.feeCents;
  const execDay = localDay(Math.min(fill.executedAtMs, ctx.now), state.timezone);
  const dated = ledgerFor(state, execDay);

  state.day.cashCents -= debit;
  dated.grossBuySpendCents += debit;
  if (dated !== state.day) {
    ctx.note("STATE", "LATE_FILL_DATED", {
      eventId: fill.fillId,
      ticker: order.ticker,
      detail: { orderId: order.orderId, executedDay: execDay, receivedDay: state.day.localDay, debitCents: debit },
    });
  }

  // The verified debit replaces the same amount of reservation (cash is not debited twice).
  // The first applied fill frees the held (possibly provisional) entry slot.
  const res = state.reservations[order.orderId];
  if (res) {
    res.remainingCents = Math.max(0, res.remainingCents - debit);
    if (firstFill) res.holdsEntrySlot = false;
  }
  countBuyOnEarliestFillDay(ctx, order, fill.executedAtMs, execDay);

  // Position: a new entry order opens a fresh position (one position per contract).
  const existing = state.positions[order.ticker];
  const entryBook = order.entryBook!;
  if (!existing || existing.entryOrderId !== order.orderId) {
    state.positions[order.ticker] = {
      ticker: order.ticker,
      gameId: order.gameId,
      entryOrderId: order.orderId,
      qty: 0,
      costCents: 0,
      feesCents: 0,
      exitFeesCents: 0,
      realizedPnlCents: 0,
      entryBook,
      entryQty: 0,
      entryProceedsCents: 0,
      exit: { latched: false, latchedAtMs: null, activeSellOrderId: null, lastSellTerminalAtMs: null, alertedAtMs: null, urgentAtMs: null },
    };
  }
  const pos = state.positions[order.ticker]!;
  pos.qty += fill.qty;
  pos.costCents += notional;
  pos.feesCents += fill.feeCents;
  // B_entry: proceeds from selling the total filled quantity into the stored entry book.
  pos.entryQty = order.filledQty;
  pos.entryProceedsCents = grossProceeds(entryBook.yesBids, pos.entryQty);

  ctx.note("STATE", "FILL_APPLIED", {
    eventId: fill.fillId,
    ticker: order.ticker,
    detail: {
      orderId: order.orderId,
      side: "BUY",
      qty: fill.qty,
      priceCents: fill.priceCents,
      feeCents: fill.feeCents,
      debitCents: debit,
      firstFill,
      executedDay: execDay,
      filledBuysToday: state.day.filledBuysToday,
      reservationRemainingCents: res ? res.remainingCents : null,
      positionQty: pos.qty,
      entryProceedsCents: pos.entryProceedsCents,
    },
  });

  if (order.status === "TERMINAL") reconcileBuy(ctx, order);
}

/** Count the buy once, on the local day of its earliest actual fill (moving it if an earlier fill arrives late). */
function countBuyOnEarliestFillDay(ctx: EngineCtx, order: Order, execAtMs: number, execDay: string): void {
  const { state } = ctx;
  if (order.firstFillExecAtMs === null || order.countedDay === null) {
    order.firstFillExecAtMs = execAtMs;
    order.countedDay = execDay;
    ledgerFor(state, execDay).filledBuysToday += 1;
    return;
  }
  if (execAtMs >= order.firstFillExecAtMs) return;
  order.firstFillExecAtMs = execAtMs;
  if (execDay === order.countedDay) return;
  ledgerFor(state, order.countedDay).filledBuysToday -= 1;
  ledgerFor(state, execDay).filledBuysToday += 1;
  ctx.note("STATE", "BUY_COUNT_REDATED", { ticker: order.ticker, detail: { orderId: order.orderId, from: order.countedDay, to: execDay } });
  order.countedDay = execDay;
}

/**
 * Sale: cash goes up by proceeds minus fee. Entry cost and entry fees are removed at the
 * average per contract (floored); whatever is left is removed when the position reaches 0.
 * Sales never touch gross buy spend, the buy count or D.
 */
function applySellFill(ctx: EngineCtx, order: Order, fill: FillEvent): void {
  const { state, profile } = ctx;
  const pos = state.positions[order.ticker]!;
  const proceeds = fill.qty * fill.priceCents;
  const closing = fill.qty === pos.qty;
  const costRemoved = closing ? pos.costCents : Math.floor(pos.costCents / pos.qty) * fill.qty;
  const entryFeesRemoved = closing ? pos.feesCents : Math.floor(pos.feesCents / pos.qty) * fill.qty;
  const realized = proceeds - fill.feeCents - costRemoved - entryFeesRemoved;

  state.day.cashCents += proceeds - fill.feeCents;
  pos.qty -= fill.qty;
  pos.costCents -= costRemoved;
  pos.feesCents -= entryFeesRemoved;
  pos.exitFeesCents += fill.feeCents;
  pos.realizedPnlCents += realized;

  ctx.note("STATE", "FILL_APPLIED", {
    eventId: fill.fillId,
    ticker: order.ticker,
    detail: {
      orderId: order.orderId,
      side: "SELL",
      qty: fill.qty,
      priceCents: fill.priceCents,
      feeCents: fill.feeCents,
      creditCents: proceeds - fill.feeCents,
      costRemovedCents: costRemoved,
      entryFeesRemovedCents: entryFeesRemoved,
      realizedPnlCents: realized,
      positionQty: pos.qty,
    },
  });

  if (pos.qty === 0) {
    // Closed: the latch is done; re-entry needs a cooldown, then a new low and a new crossing.
    pos.exit.latched = false;
    const sig = state.signals[order.ticker] ?? newSignal();
    state.signals[order.ticker] = startCooldown(sig, ctx.now, profile.cooldownMs);
    ctx.note("STATE", "POSITION_CLOSED", {
      ticker: order.ticker,
      detail: { realizedPnlCents: pos.realizedPnlCents, cooldownUntilMs: ctx.now + profile.cooldownMs },
    });
  }
  if (order.status === "TERMINAL") reconcileSell(ctx, order);
}

export function onOrderOutcome(ctx: EngineCtx, ev: OrderOutcomeEvent): void {
  const order = ctx.state.orders[ev.orderId];
  const base = { eventId: ev.id };
  if (!order) return ctx.note("IGNORE", "OUTCOME_UNKNOWN_ORDER", { ...base, detail: { orderId: ev.orderId } });
  const withTicker = { ...base, ticker: order.ticker };

  if (ev.status === "TERMINAL") {
    const reported = ev.filledQty;
    if (reported === undefined || !Number.isInteger(reported) || reported < 0 || reported > order.qty) {
      return ctx.note("IGNORE", "OUTCOME_INVALID", { ...withTicker, detail: { filledQty: reported ?? null, orderQty: order.qty } });
    }
    const wasTerminal = order.status === "TERMINAL";
    order.status = "TERMINAL";
    order.terminalAtMs ??= ctx.now;
    ctx.note("STATE", "ORDER_TERMINAL", {
      ...withTicker,
      detail: { orderId: order.orderId, reportedFilledQty: reported, recordedFilledQty: order.filledQty, repeat: wasTerminal },
    });
    if (reported < order.filledQty) {
      // Applied fills are facts and are kept; surface the disagreement for the operator.
      ctx.note("STATE", "TERMINAL_FILL_MISMATCH", {
        ...withTicker,
        detail: { orderId: order.orderId, reportedFilledQty: reported, appliedFilledQty: order.filledQty },
      });
    }
    order.reportedFilledQty = Math.max(reported, order.filledQty, order.reportedFilledQty ?? 0);
    if (order.side === "BUY") reconcileBuy(ctx, order);
    else reconcileSell(ctx, order);
    return;
  }

  if (order.status === "TERMINAL") {
    return ctx.note("IGNORE", "OUTCOME_IGNORED", { ...withTicker, detail: { status: ev.status, orderId: order.orderId } });
  }
  if (ev.status === "UNKNOWN") {
    // Keep the full reservation and slot (buys) / block further sells (sells). Never resend;
    // only a TERMINAL outcome reconciles it.
    order.status = "UNKNOWN";
    return ctx.note("STATE", "ORDER_UNKNOWN", { ...withTicker, detail: { orderId: order.orderId, side: order.side } });
  }
  // ACCEPTED is an acknowledgement only: not a fill, and it never upgrades UNKNOWN.
  if (order.status === "SENDING") order.status = "ACCEPTED";
  ctx.note("STATE", "ORDER_ACCEPTED", { ...withTicker, detail: { orderId: order.orderId, status: order.status } });
}

/** Fills the exchange reported in TERMINAL that we have not received yet. */
function missingFillQty(order: Order): number {
  return Math.max(0, (order.reportedFilledQty ?? order.filledQty) - order.filledQty);
}

/**
 * For a TERMINAL buy: keep enough reservation for fills the exchange reported but we have not
 * received yet (at the 81-cent worst case), and release the rest. Idempotent; once the
 * reservation is fully released it is deleted, so a release can only happen once.
 */
function reconcileBuy(ctx: EngineCtx, order: Order): void {
  const { state, profile } = ctx;
  const res = state.reservations[order.orderId];
  if (!res) return;
  const missingQty = missingFillQty(order);
  const keep = Math.min(res.remainingCents, missingQty * (profile.buyCapCents + profile.feeCentsPerContract));
  const released = res.remainingCents - keep;
  res.remainingCents = keep;

  if (missingQty > 0) {
    ctx.note("STATE", "AWAITING_FILLS", {
      ticker: order.ticker,
      detail: { orderId: order.orderId, missingQty, keptCents: keep, releasedCents: released },
    });
    return;
  }

  delete state.reservations[order.orderId];
  const zeroFill = order.filledQty === 0;
  ctx.note("STATE", "RESERVATION_RELEASED", {
    ticker: order.ticker,
    detail: { orderId: order.orderId, releasedCents: released, slotReleased: zeroFill },
  });
  if (zeroFill) {
    // Confirmed unsuccessful attempt: cooldown, then a new low is required.
    const sig = state.signals[order.ticker] ?? newSignal();
    state.signals[order.ticker] = startCooldown(sig, ctx.now, profile.cooldownMs);
  }
}

/**
 * For a TERMINAL sell: while reported fills are still missing, the sell stays active (we must
 * not sell contracts the exchange already sold). Once complete, the next sell may follow after
 * the 2-second retry wait, counted from terminalAtMs.
 */
function reconcileSell(ctx: EngineCtx, order: Order): void {
  const pos = ctx.state.positions[order.ticker];
  if (!pos || pos.exit.activeSellOrderId !== order.orderId) return;
  const missingQty = missingFillQty(order);
  if (missingQty > 0) {
    ctx.note("STATE", "AWAITING_FILLS", { ticker: order.ticker, detail: { orderId: order.orderId, missingQty } });
    return;
  }
  pos.exit.activeSellOrderId = null;
  pos.exit.lastSellTerminalAtMs = order.terminalAtMs;
}
