// Local-day ledger: day boundaries in the configured IANA timezone (default UTC), rollover
// driven by event time, and dated ledgers for earlier days.
//
// At rollover (Scenario 1, section 3): D = cash - active buy reservations (frozen for the day);
// E0 = cash + L from a valid midnight valuation (L = 0 exactly when nothing is held). Without a
// valid baseline the new day blocks new entries until the next day; a later baseline is never
// invented. Obligations carry over unchanged: reservations, pending (provisional) entry slots,
// UNKNOWN orders, positions, latched exits, cooldowns and the risk halt. Entry arming resets.

import { limitsFor } from "./config.js";
import type { EngineCtx } from "./context.js";
import { resetArms } from "./signal.js";
import { openReservationsCents, pendingEntrySlots } from "./sizing.js";
import type { DayLedger, EngineEvent, EngineState, Ms } from "./types.js";
import { usableL } from "./valuation.js";

const formatters = new Map<string, Intl.DateTimeFormat>();

/** "YYYY-MM-DD" of an epoch-ms timestamp in the given IANA timezone. */
export function localDay(ms: Ms, timezone: string): string {
  let f = formatters.get(timezone);
  if (!f) {
    f = new Intl.DateTimeFormat("en-CA", { timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit" });
    formatters.set(timezone, f);
  }
  return f.format(new Date(ms)); // en-CA formats as YYYY-MM-DD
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
 * The dated ledger for a local day: today's, or an earlier day's (created empty if the engine
 * never tracked that day). Days after today map to today.
 */
export function ledgerFor(state: EngineState, day: string): DayLedger {
  if (day >= state.day.localDay) return state.day;
  state.pastDays[day] ??= {
    localDay: day,
    openingCashDCents: 0,
    openingEquityE0Cents: 0,
    cashCents: 0,
    externalFlowsCents: 0,
    liquidationValueCents: null,
    valuationAtMs: null,
    filledBuysToday: 0,
    grossBuySpendCents: 0,
    carriedReservationsCents: 0,
    baselineVerified: false,
  };
  return state.pastDays[day];
}

/**
 * Roll the day forward if the event belongs to a later local day. Event times later than the
 * engine clock are capped at the clock, so a bogus future-dated report cannot open tomorrow early.
 */
export function maybeRollover(ctx: EngineCtx, event: EngineEvent): void {
  const { state, profile } = ctx;
  const t = Math.min(eventTimeMs(event), ctx.now);
  const newDay = localDay(t, state.timezone);
  if (newDay <= state.day.localDay) return;

  const old = state.day;
  state.pastDays[old.localDay] = structuredClone(old);

  const cash = old.cashCents;
  const reserved = openReservationsCents(state);
  const L = usableL(state, ctx.now, profile); // valid midnight valuation, 0 when flat, else null
  state.day = {
    localDay: newDay,
    openingCashDCents: cash - reserved, // D, frozen: confirmed cash net of active buy reservations
    openingEquityE0Cents: cash + (L ?? 0), // E0 = C + L; only meaningful when the baseline is valid
    cashCents: cash,
    externalFlowsCents: 0,
    liquidationValueCents: old.liquidationValueCents, // kept with its timestamp; validity decides use
    valuationAtMs: old.valuationAtMs,
    filledBuysToday: 0,
    grossBuySpendCents: 0,
    carriedReservationsCents: reserved,
    baselineVerified: L !== null,
  };
  const limits = limitsFor(state.day.openingCashDCents, state.day.openingEquityE0Cents);
  ctx.note("STATE", "DAY_ROLLOVER", {
    detail: {
      oldDay: old.localDay,
      newDay,
      timezone: state.timezone,
      oldFilledBuys: old.filledBuysToday,
      oldGrossBuySpendCents: old.grossBuySpendCents,
      C: cash,
      D: state.day.openingCashDCents,
      E0: state.day.openingEquityE0Cents,
      L,
      maxBuyDebitCents: limits.maxBuyDebitCents,
      lossHaltCents: limits.lossHaltCents,
      totalExposureCapCents: limits.totalExposureCapCents,
      perGameExposureCapCents: limits.perGameExposureCapCents,
      carriedReservationsCents: reserved,
      carriedPendingSlots: pendingEntrySlots(state),
      dailySpendRemainingCents: state.day.openingCashDCents - reserved,
      riskHalted: state.riskHalted,
      baselineVerified: state.day.baselineVerified,
    },
  });
  resetArms(ctx, "DAY_ROLLOVER");
}
