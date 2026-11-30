// Pure order-book helpers. No state, no clock reads: every input is passed in.
//
// A book has YES bids and NO bids. To BUY YES we need someone selling YES; a NO bid at p is
// equivalent to a YES ask at 100 - p. To SELL YES we hit the YES bids directly.

import type { Cents, Ms, PriceLevel } from "./types.js";

/** Keep levels with a valid price (1..99) and positive whole qty; merge duplicates; sort. */
function normalize(levels: readonly PriceLevel[], order: "asc" | "desc"): PriceLevel[] {
  const byPrice = new Map<Cents, number>();
  for (const [price, qty] of levels) {
    if (!Number.isInteger(price) || price < 1 || price > 99) continue;
    if (!Number.isInteger(qty) || qty <= 0) continue;
    byPrice.set(price, (byPrice.get(price) ?? 0) + qty);
  }
  const sorted = [...byPrice.entries()].sort((a, b) => (order === "asc" ? a[0] - b[0] : b[0] - a[0]));
  return sorted.map(([price, qty]) => [price, qty] as const);
}

/** YES bids, best (highest) first. */
export function sortedYesBids(yesBids: readonly PriceLevel[]): PriceLevel[] {
  return normalize(yesBids, "desc");
}

/** YES asks derived from NO bids (ask = 100 - NO bid), cheapest first. */
export function yesAsks(noBids: readonly PriceLevel[]): PriceLevel[] {
  return normalize(
    noBids.map(([price, qty]) => [100 - price, qty] as const),
    "asc",
  );
}

/** Cheapest YES ask, or null if there are no NO bids. */
export function bestYesAsk(noBids: readonly PriceLevel[]): Cents | null {
  return yesAsks(noBids)[0]?.[0] ?? null;
}

/** Highest YES bid, or null if there are none. */
export function bestYesBid(yesBids: readonly PriceLevel[]): Cents | null {
  return sortedYesBids(yesBids)[0]?.[0] ?? null;
}

/** Depth/sell floor: max(1, bestYesBid - tolerance). Null when there are no YES bids. */
export function depthFloorCents(yesBids: readonly PriceLevel[], toleranceCents: Cents): Cents | null {
  const best = bestYesBid(yesBids);
  return best === null ? null : Math.max(1, best - toleranceCents);
}

/** Total YES bid quantity priced at or above the depth floor. 0 when there are no bids. */
export function qualifyingYesDepth(yesBids: readonly PriceLevel[], toleranceCents: Cents): number {
  const floor = depthFloorCents(yesBids, toleranceCents);
  if (floor === null) return 0;
  return sortedYesBids(yesBids)
    .filter(([price]) => price >= floor)
    .reduce((sum, [, qty]) => sum + qty, 0);
}

/**
 * B(q) as gross cents: proceeds from selling q contracts into the YES bids, best price first.
 * Quantity the book can't absorb contributes 0. Only meaningful for a fresh book; the caller
 * must check freshness first (stale/missing data is not a zero mark).
 */
export function grossProceeds(yesBids: readonly PriceLevel[], qty: number): Cents {
  if (!Number.isInteger(qty) || qty < 0) throw new Error(`grossProceeds: bad qty ${qty}`);
  let remaining = qty;
  let proceeds = 0;
  for (const [price, levelQty] of sortedYesBids(yesBids)) {
    if (remaining === 0) break;
    const take = Math.min(remaining, levelQty);
    proceeds += take * price;
    remaining -= take;
  }
  return proceeds;
}

/**
 * A book (or trade) is fresh when it isn't from the future and its age is at most maxAgeMs.
 * Age is measured from exchange execution time, not receipt, so a late-delivered old snapshot
 * counts as stale. Exactly maxAgeMs old is still fresh.
 */
export function isFresh(executedAtMs: Ms, nowMs: Ms, maxAgeMs: Ms): boolean {
  return executedAtMs <= nowMs && nowMs - executedAtMs <= maxAgeMs;
}
