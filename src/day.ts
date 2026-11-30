// UTC day rollover, driven by event time. On the first accepted event of a new UTC day the old
// day is closed (kept in closedDays) and a new day is opened from the current cash and L.
// Obligations carry over: reservations, pending entry slots, UNKNOWN orders, positions, latched
// exits and the risk halt are untouched.

import { limitsFor } from "./config.js";
import type { EngineCtx } from "./context.js";
import { openReservationsCents, pendingEntrySlots } from "./sizing.js";
import type { EngineEvent, Ms } from "./types.js";

/** "YYYY-MM-DD" for an epoch-ms timestamp, in UTC. */
export function utcDay(ms: Ms): string {
  return new Date(ms).toISOString().slice(0, 10);
}

/** Start of the UTC day (00:00:00.000) as epoch ms. */
export function utcDayStartMs(day: string): Ms {
  return Date.parse(`${day}T00:00:00.000Z`);
}

/** The time an event happened, as far as the day ledger is concerned. */
export function eventTimeMs(event: EngineEvent): Ms {
  switch (event.kind) {
    case "TRADE":
    case "BOOK":
    case "FILL":
      return event.executedAtMs;
    case "ORDER_OUTCOME":
      return event.receivedAtMs;
    case "OPERATOR":
    case "EXTERNAL_FLOW":
    case "VALUATION":
      return event.atMs;
  }
}

/**
 * Roll the day forward if the event belongs to a later UTC day. Event times later than the
 * engine clock are capped at the clock, so a bogus future-dated report cannot open tomorrow early.
 */
export function maybeRollover(ctx: EngineCtx, event: EngineEvent): void {
  const t = Math.min(eventTimeMs(event), ctx.now);
  const newDay = utcDay(t);
  if (newDay <= ctx.state.day.dayUtc) return;

  const { state } = ctx;
  const old = state.day;
  state.closedDays.push(structuredClone(old));

  const cash = old.cashCents;
  // With nothing held, L = 0 is exact. With positions held, the carried L is only provisional:
  // E0 is not verified until a VALUATION arrives in the new day, and new entries wait for it.
  const holding = Object.values(state.positions).some((p) => p.qty > 0);
  const L = holding ? old.liquidationValueCents : 0;
  const carried = openReservationsCents(state);
  state.day = {
    dayUtc: newDay,
    openingCashDCents: cash, // frozen for the new day
    openingEquityE0Cents: cash + (L ?? 0), // provisional while holding, until DAY_BASELINE_SET
    cashCents: cash,
    externalFlowsCents: 0,
    liquidationValueCents: L,
    filledBuysToday: 0,
    grossBuySpendCents: 0,
    carriedReservationsCents: carried,
    baselineVerified: !holding,
  };
  const limits = limitsFor(state.day.openingCashDCents, state.day.openingEquityE0Cents);
  ctx.note("STATE", "DAY_ROLLOVER", {
    detail: {
      oldDay: old.dayUtc,
      newDay,
      oldFilledBuys: old.filledBuysToday,
      oldGrossBuySpendCents: old.grossBuySpendCents,
      D: state.day.openingCashDCents,
      E0: state.day.openingEquityE0Cents,
      L: L,
      maxBuyDebitCents: limits.maxBuyDebitCents,
      lossHaltCents: limits.lossHaltCents,
      totalExposureCapCents: limits.totalExposureCapCents,
      perGameExposureCapCents: limits.perGameExposureCapCents,
      carriedReservationsCents: carried,
      carriedPendingSlots: pendingEntrySlots(state),
      freeCashCents: cash - carried,
      dailySpendRemainingCents: state.day.openingCashDCents - carried,
      riskHalted: state.riskHalted,
      baselineVerified: state.day.baselineVerified,
    },
  });
}

/**
 * First valuation of a day opened with positions held: fix E0 so the loss is 0 at this moment.
 * E0 = C - F + L (cash net of today's external flows, plus L), so a deposit made between midnight
 * and this valuation is neither counted as equity twice nor reported as a loss.
 */
export function setDayBaseline(ctx: EngineCtx): void {
  const day = ctx.state.day;
  if (day.baselineVerified || day.liquidationValueCents === null) return;
  day.openingEquityE0Cents = day.cashCents - day.externalFlowsCents + day.liquidationValueCents;
  day.baselineVerified = true;
  const limits = limitsFor(day.openingCashDCents, day.openingEquityE0Cents);
  ctx.note("STATE", "DAY_BASELINE_SET", {
    detail: {
      dayUtc: day.dayUtc,
      E0: day.openingEquityE0Cents,
      C: day.cashCents,
      F: day.externalFlowsCents,
      L: day.liquidationValueCents,
      lossHaltCents: limits.lossHaltCents,
      totalExposureCapCents: limits.totalExposureCapCents,
      perGameExposureCapCents: limits.perGameExposureCapCents,
    },
  });
}
