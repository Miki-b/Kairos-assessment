// Authoritative mock profile (brief, page 2). All money is integer cents, all times are ms.
//
// Percentages are stored as basis points (1% = 100 bps) and applied with integer math:
//   pctOf(amount, bps) = floor(amount * bps / 10_000)
// Flooring is the conservative direction for every limit here: caps and the per-buy budget
// get slightly smaller, and the loss-halt threshold gets slightly lower (so it halts no later).
// With the page-2 values every result is exact, so no rounding actually happens.

import type { Cents } from "./types.js";

/** floor(amountCents * bps / 10000), integers only. */
export function pctOf(amountCents: Cents, bps: number): Cents {
  if (!Number.isSafeInteger(amountCents) || !Number.isSafeInteger(bps)) {
    throw new Error(`pctOf expects integers, got ${amountCents}, ${bps}`);
  }
  return Math.floor((amountCents * bps) / 10_000);
}

/** Static profile values. D and E0 are defaults; the day ledger freezes the actual values daily. */
export const PROFILE = {
  openingCashDCents: 50_000, // D: $500, frozen at day open
  openingEquityE0Cents: 50_000, // E0: $500, frozen at day open

  maxBuyDebitBps: 100, // 1% of D, fee-inclusive, per buy
  lossHaltBps: 500, // 5% of E0; loss >= threshold halts (equality triggers)
  totalExposureCapBps: 2_000, // 20% of E0 across all positions + pending buys
  perGameExposureCapBps: 200, // 2% of E0 per canonical game ID

  maxContractSlots: 20, // max distinct contracts with an active intent or position
  maxFilledBuysPerDay: 100, // distinct buy orders with a positive fill, per local day

  armWindowMs: 60_000, // a qualifying low arms the signal for this long
  cooldownMs: 60_000, // after a skip / failed attempt / closed position
  maxTradeAgeMs: 2_000, // trades older than this are stale
  maxBookAgeMs: 2_000, // books older than this are stale
  exitRetryMs: 2_000, // min wait after a terminal partial exit before the next sell
  maxValuationAgeMs: 2_000, // a supplied valuation L is as fresh as the books behind it
  exitUrgentMs: 30_000, // a blocked/uncertain exit unresolved this long after EXIT_ALERT is EXIT_URGENT

  feeCentsPerContract: 1, // mock fee: 1 cent per filled contract, each side

  armPriceCents: 79, // a trade at or below this arms the signal
  crossPriceCents: 80, // crossing from below this to at least this triggers the entry
  buyCapCents: 80, // IOC buy limit price; also used to size the reservation
  depthToleranceCents: 2, // qualifying depth / sell floor = max(1, best YES bid - 2)
} as const;

/** Money limits derived from the frozen day values D and E0. */
export interface Limits {
  maxBuyDebitCents: Cents;
  lossHaltCents: Cents;
  totalExposureCapCents: Cents;
  perGameExposureCapCents: Cents;
}

export function limitsFor(openingCashD: Cents, openingEquityE0: Cents): Limits {
  return {
    maxBuyDebitCents: pctOf(openingCashD, PROFILE.maxBuyDebitBps),
    lossHaltCents: pctOf(openingEquityE0, PROFILE.lossHaltBps),
    totalExposureCapCents: pctOf(openingEquityE0, PROFILE.totalExposureCapBps),
    perGameExposureCapCents: pctOf(openingEquityE0, PROFILE.perGameExposureCapBps),
  };
}

/** Limits for the default profile: 500, 2500, 10000 and 1000 cents. */
export const DEFAULT_LIMITS: Limits = limitsFor(PROFILE.openingCashDCents, PROFILE.openingEquityE0Cents);

/** Profile shape with plain numbers, so tests can pass a modified copy. */
export type Profile = { readonly [K in keyof typeof PROFILE]: number };
