// Fills and order outcomes: turns exchange reports into owned positions, counts and ledger
// moves, and releases reservations only when the unused part is confirmed.

import type { Profile } from "./config.js";
import { grossProceeds } from "./book.js";
import { newSignal, startCooldown } from "./signal.js";
import type {
  EngineState,
  FillEvent,
  Ms,
  Order,
  OrderOutcomeEvent,
  ReasonCode,
  TraceEntry,
  TraceKind,
} from "./types.js";

export interface OrderCtx {
  state: EngineState;
  profile: Profile;
  now: Ms;
  note: (kind: TraceKind, reason: ReasonCode, extra?: Omit<TraceEntry, "n" | "atMs" | "kind" | "reason">) => void;
}

export function onFill(ctx: OrderCtx, fill: FillEvent): void {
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
    return ctx.note("IGNORE", "UNHANDLED_EVENT", { ...withTicker, detail: { kind: "SELL_FILL" } }); // step 6
  }
  applyBuyFill(ctx, order, fill);
}

function applyBuyFill(ctx: OrderCtx, order: Order, fill: FillEvent): void {
  const { state } = ctx;
  const day = state.day;
  const notional = fill.qty * fill.priceCents;
  const debit = notional + fill.feeCents;
  const firstFill = order.filledQty === 0;

  state.seenFillIds[fill.fillId] = true;
  order.filledQty += fill.qty;
  order.filledNotionalCents += notional;
  order.feesCents += fill.feeCents;
  order.fillIds.push(fill.fillId);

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

export function onOrderOutcome(ctx: OrderCtx, ev: OrderOutcomeEvent): void {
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
    // Fills are facts we already applied; never believe fewer than we recorded.
    order.reportedFilledQty = Math.max(reported, order.filledQty, order.reportedFilledQty ?? 0);
    ctx.note("STATE", "ORDER_TERMINAL", {
      ...withTicker,
      detail: { orderId: order.orderId, reportedFilledQty: reported, recordedFilledQty: order.filledQty, repeat: wasTerminal },
    });
    if (order.side === "BUY") reconcileBuy(ctx, order);
    return;
  }

  if (order.status === "TERMINAL") {
    return ctx.note("IGNORE", "OUTCOME_IGNORED", { ...withTicker, detail: { status: ev.status, orderId: order.orderId } });
  }
  if (ev.status === "UNKNOWN") {
    // Keep the full reservation and slot. Never resend; only a TERMINAL outcome reconciles it.
    order.status = "UNKNOWN";
    return ctx.note("STATE", "ORDER_UNKNOWN", { ...withTicker, detail: { orderId: order.orderId } });
  }
  // ACCEPTED is an acknowledgement only: not a fill, and it never upgrades UNKNOWN.
  if (order.status === "SENT") order.status = "ACCEPTED";
  ctx.note("STATE", "ORDER_ACCEPTED", { ...withTicker, detail: { orderId: order.orderId, status: order.status } });
}

/**
 * For a TERMINAL buy: keep enough reservation for fills the exchange reported but we have not
 * received yet (at the 81-cent worst case), and release the rest. Idempotent; once the
 * reservation is fully released it is deleted, so a release can only happen once.
 */
function reconcileBuy(ctx: OrderCtx, order: Order): void {
  const { state, profile } = ctx;
  const res = state.reservations[order.orderId];
  if (!res) return;
  const expected = order.reportedFilledQty ?? order.filledQty;
  const missingQty = Math.max(0, expected - order.filledQty);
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
