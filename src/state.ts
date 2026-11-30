// Initial engine state. New state starts in OFF so nothing can trade until a mode is chosen.

import { PROFILE } from "./config.js";
import type { Cents, EngineState, Mode } from "./types.js";

export interface InitialStateOptions {
  dayUtc: string; // "YYYY-MM-DD"
  openingCashDCents?: Cents; // default: profile D
  openingEquityE0Cents?: Cents; // default: profile E0
  cashCents?: Cents; // default: D
  mode?: Mode; // default: OFF
}

export function createInitialState(opts: InitialStateOptions): EngineState {
  const D = opts.openingCashDCents ?? PROFILE.openingCashDCents;
  return {
    schemaVersion: 1,
    mode: opts.mode ?? "OFF",
    riskHalted: false,
    needsResume: false,
    day: {
      dayUtc: opts.dayUtc,
      openingCashDCents: D,
      openingEquityE0Cents: opts.openingEquityE0Cents ?? PROFILE.openingEquityE0Cents,
      cashCents: opts.cashCents ?? D,
      externalFlowsCents: 0,
      liquidationValueCents: null,
      filledBuysToday: 0,
      grossBuySpendCents: 0,
      carriedReservationsCents: 0,
      baselineVerified: true, // the initial D and E0 are given
    },
    reservations: {},
    orders: {},
    positions: {},
    signals: {},
    books: {},
    lastSeq: {},
    seenEventIds: {},
    seenFillIds: {},
    nextId: 1,
    trace: [],
    closedDays: [],
  };
}
