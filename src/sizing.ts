// Entry sizing and the ledger queries it needs. Pure functions over EngineState.
//
// Every limit is turned into "how many contracts fit" using the worst-case per-contract debit
// (80-cent cap + 1-cent fee = 81). The planned quantity is the smallest of those; the limit
// that produced it is reported as `binding`.

import type { Limits, Profile } from "./config.js";
import { yesAsks } from "./book.js";
import type { Cents, EngineState, GameId, PriceLevel } from "./types.js";

/** Sum of unreleased buy reservations (optionally for one game). */
export function openReservationsCents(state: EngineState, gameId?: GameId): Cents {
  return Object.values(state.reservations)
    .filter((r) => gameId === undefined || r.gameId === gameId)
    .reduce((sum, r) => sum + r.remainingCents, 0);
}

/** Exposure = remaining entry cost + entry fees of held positions + open buy reservations. */
export function exposureCents(state: EngineState, gameId?: GameId): Cents {
  const held = Object.values(state.positions)
    .filter((p) => gameId === undefined || p.gameId === gameId)
    .reduce((sum, p) => sum + p.costCents + p.feesCents, 0);
  return held + openReservationsCents(state, gameId);
}

/** Buy orders still holding a daily-quota slot (no positive fill yet, not confirmed zero-fill). */
export function pendingEntrySlots(state: EngineState): number {
  return Object.values(state.reservations).filter((r) => r.holdsEntrySlot).length;
}

/** Contracts using a slot: held positions plus any order not yet TERMINAL. */
export function activeContractCount(state: EngineState): number {
  const tickers = new Set<string>();
  for (const p of Object.values(state.positions)) if (p.qty > 0) tickers.add(p.ticker);
  for (const o of Object.values(state.orders)) if (o.status !== "TERMINAL") tickers.add(o.ticker);
  return tickers.size;
}

export const SIZING_LIMITS = [
  "maxBuyDebit", // 1% of D, fee-inclusive
  "freeCash", // cash - open reservations
  "dailySpend", // D - grossBuySpend - open reservations (README assumption)
  "totalExposure", // 20% of E0 - total exposure
  "gameExposure", // 2% of E0 - exposure for this game (all its tickers)
  "slots", // fewer than 20 active contracts
  "askQty", // YES ask quantity available at or below the 80-cent cap
] as const;
export type SizingLimit = (typeof SIZING_LIMITS)[number];

export interface SizingPlan {
  qty: number;
  binding: SizingLimit; // the limit that set qty (first in SIZING_LIMITS order on ties)
  perContractCents: Cents; // 81
  maxQtyBy: Record<SizingLimit, number | null>; // contracts each limit allows; null = not limiting
}

export function planEntrySize(
  state: EngineState,
  gameId: GameId,
  noBids: readonly PriceLevel[],
  profile: Profile,
  limits: Limits,
): SizingPlan {
  const perContract = profile.buyCapCents + profile.feeCentsPerContract;
  const fit = (budget: Cents) => Math.max(0, Math.floor(budget / perContract));
  const reserved = openReservationsCents(state);
  const day = state.day;

  const maxQtyBy: Record<SizingLimit, number | null> = {
    maxBuyDebit: fit(limits.maxBuyDebitCents),
    freeCash: fit(day.cashCents - reserved),
    dailySpend: fit(day.openingCashDCents - day.grossBuySpendCents - reserved),
    totalExposure: fit(limits.totalExposureCapCents - exposureCents(state)),
    gameExposure: fit(limits.perGameExposureCapCents - exposureCents(state, gameId)),
    slots: activeContractCount(state) < profile.maxContractSlots ? null : 0,
    askQty: yesAsks(noBids)
      .filter(([price]) => price <= profile.buyCapCents)
      .reduce((sum, [, qty]) => sum + qty, 0),
  };

  let binding: SizingLimit = "maxBuyDebit";
  let qty = Infinity;
  for (const name of SIZING_LIMITS) {
    const allowed = maxQtyBy[name];
    if (allowed !== null && allowed < qty) {
      qty = allowed;
      binding = name;
    }
  }
  return { qty, binding, perContractCents: perContract, maxQtyBy };
}
