// Liquidation value L, DATA_HALT and the daily loss terms.
//
// L comes from VALUATION events (the brief lets fixtures supply a conservative L). A supplied
// valuation is valid only while it is fresh (no older than maxValuationAgeMs, like the books it
// stands for) and no fill has changed positions since it was taken. With nothing held, L = 0 is
// exact. With positions held and no valid valuation, the state is DATA_HALT: new entries are
// blocked and the loss is not computed from an invented value (Scenario 1, section 3A).

import type { Profile } from "./config.js";
import type { Cents, EngineState, Ms } from "./types.js";

export function holdingPositions(state: EngineState): boolean {
  return Object.values(state.positions).some((p) => p.qty > 0);
}

export function valuationValid(state: EngineState, now: Ms, profile: Profile): boolean {
  const { liquidationValueCents: L, valuationAtMs: at } = state.day;
  if (L === null || at === null) return false;
  if (state.lastPositionChangeAtMs !== null && at < state.lastPositionChangeAtMs) return false;
  return now - at <= profile.maxValuationAgeMs;
}

/** L to use now: a valid valuation, else 0 when flat, else null (unknown: DATA_HALT). */
export function usableL(state: EngineState, now: Ms, profile: Profile): Cents | null {
  if (valuationValid(state, now, profile)) return state.day.liquidationValueCents;
  return holdingPositions(state) ? null : 0;
}

export function dataHalt(state: EngineState, now: Ms, profile: Profile): boolean {
  return usableL(state, now, profile) === null;
}

export interface LossTerms {
  loss: Cents;
  E0: Cents;
  F: Cents;
  C: Cents;
  L: Cents;
}

/** Daily loss = max(0, E0 + F - C - L), or null when it cannot be verified (no baseline / DATA_HALT). */
export function lossTerms(state: EngineState, now: Ms, profile: Profile): LossTerms | null {
  const day = state.day;
  if (!day.baselineVerified) return null;
  const L = usableL(state, now, profile);
  if (L === null) return null;
  const E0 = day.openingEquityE0Cents;
  const F = day.externalFlowsCents;
  const C = day.cashCents;
  return { loss: Math.max(0, E0 + F - C - L), E0, F, C, L };
}
