// Fills and order outcomes: turns exchange reports into owned positions, counts and ledger
// moves, and releases reservations only when the unused part is confirmed.

import { grossProceeds } from "./book.js";
import type { EngineCtx } from "./context.js";
import { utcDay, utcDayStartMs } from "./day.js";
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

  // A fill that executed before the current day began (it arrived after rollover) is booked to
  // the current day: the old day is closed, and counting it now is the conservative choice.
  if (fill.executedAtMs < utcDayStartMs(state.day.dayUtc)) {
    ctx.note("STATE", "FILL_FROM_PREVIOUS_DAY", {
      ...withTicker,
      detail: { executedDay: utcDay(fill.executedAtMs), bookedDay: state.day.dayUtc },
    });
  }

  // Common bookkeeping for an applied fill.
  state.seenFillIds[fill.fillId] = true;
  const firstFill = order.filledQty === 0;
  order.filledQty += fill.qty;
  order.filledNotionalCents += fill.qty * fill.priceCents;
  order.feesCents += fill.feeCents;
  order.fillIds.push(fill.fillId);
  if (order.status === "SENDING") order.status = "ACCEPTED"; // a fill proves the exchange has it

  if (order.side === "BUY") applyBuyFill(ctx, order, fill, firstFill);
  else applySellFill(ctx, order, fill);
}

function applyBuyFill(ctx: EngineCtx, order: Order, fill: FillEvent, firstFill: boolean): void {
  const { state } = ctx;
  const day = state.day;
  const notional = fill.qty * fill.priceCents;
  const debit = notional + fill.feeCents;

  // Ledger: cash and gross spend move once, by the verified debit.
  day.cashCents -= debit;
  day.grossBuySpendCents += debit;

  // The verified debit replaces the same amount of reservation (cash is not debited twice).
  // The first positive fill turns the held quota slot into a counted buy.
  const res = state.reservations[order.orderId];
  if (res) {
    res.remainingCents = Math.max(0, res.remainingCents - debit);
    if (firstFill) res.holdsEntrySlot = false;
  }
  if (firstFill) day.filledBuysToday += 1;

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
      exit: { latched: false, latchedAtMs: null, activeSellOrderId: null, lastSellTerminalAtMs: null },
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
      filledBuysToday: day.filledBuysToday,
      reservationRemainingCents: res ? res.remainingCents : null,
      positionQty: pos.qty,
      entryProceedsCents: pos.entryProceedsCents,
    },
  });

  if (order.status === "TERMINAL") reconcileBuy(ctx, order);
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
