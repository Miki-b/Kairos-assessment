// Read-only status views over EngineState: what the panel shows. Pure; no engine internals.

import { grossProceeds, isFresh } from "./book.js";
import { PROFILE, limitsFor, type Profile } from "./config.js";
import { MODE_RULES } from "./modes.js";
import { dataHalt, lossTerms } from "./valuation.js";
import { exposureCents, openReservationsCents, pendingEntrySlots, activeContractCount } from "./sizing.js";
import type { EngineState, Ms, TraceEntry } from "./types.js";

/** Account-wide reasons a new entry would be blocked right now (per-signal guards excluded). */
export function entryBlockers(state: EngineState, now: Ms, profile: Profile = PROFILE): string[] {
  const out: string[] = [];
  if (!MODE_RULES[state.mode].newEntries) out.push("MODE_NOT_LIVE");
  if (state.riskHalted) out.push("RISK_HALTED");
  if (state.needsResume) out.push("NEEDS_RESUME");
  if (!state.day.baselineVerified) out.push("NO_VALID_BASELINE");
  if (dataHalt(state, now, profile)) out.push("DATA_HALT");
  if (state.day.filledBuysToday + pendingEntrySlots(state) + 1 > profile.maxFilledBuysPerDay) out.push("ENTRY_LIMIT_REACHED");
  if (activeContractCount(state) >= profile.maxContractSlots) out.push("SLOTS_FULL");
  return out;
}

export function daySummary(state: EngineState, now: Ms, profile: Profile = PROFILE) {
  const day = state.day;
  const limits = limitsFor(day.openingCashDCents, day.openingEquityE0Cents);
  const reserved = openReservationsCents(state);
  const terms = lossTerms(state, now, profile);
  return {
    localDay: day.localDay,
    timezone: state.timezone,
    D: day.openingCashDCents,
    E0: day.openingEquityE0Cents,
    baselineVerified: day.baselineVerified,
    limits,
    cashCents: day.cashCents,
    reservedCents: reserved,
    freeCashCents: day.cashCents - reserved,
    externalFlowsCents: day.externalFlowsCents,
    liquidationValueCents: day.liquidationValueCents,
    lossCents: terms ? terms.loss : null, // null: not verifiable (no valid baseline or DATA_HALT)
    dataHalt: dataHalt(state, now, profile),
    filledBuys: day.filledBuysToday,
    pendingEntrySlots: pendingEntrySlots(state),
    maxFilledBuys: profile.maxFilledBuysPerDay,
    grossBuySpendCents: day.grossBuySpendCents,
    exposureCents: exposureCents(state),
    activeContracts: activeContractCount(state),
    maxContractSlots: profile.maxContractSlots,
  };
}

export function tickerSummaries(state: EngineState, now: Ms, profile: Profile = PROFILE) {
  const tickers = new Set([...Object.keys(state.positions), ...Object.keys(state.signals)]);
  return Object.fromEntries(
    [...tickers].sort().map((ticker) => {
      const pos = state.positions[ticker];
      const sig = state.signals[ticker];
      const book = state.books[ticker];
      const fresh = book !== undefined && isFresh(book.executedAtMs, now, profile.maxBookAgeMs);
      const qty = pos?.qty ?? 0;
      const openOrders = Object.values(state.orders)
        .filter((o) => o.ticker === ticker && o.status !== "TERMINAL")
        .map((o) => ({ orderId: o.orderId, side: o.side, qty: o.qty, filledQty: o.filledQty, status: o.status }));
      return [
        ticker,
        {
          gameId: pos?.gameId ?? null,
          position: pos
            ? {
                qty,
                costCents: pos.costCents,
                entryFeesCents: pos.feesCents,
                exitFeesCents: pos.exitFeesCents,
                realizedPnlCents: pos.realizedPnlCents,
                entryOrderId: pos.entryOrderId,
                // Stop reference for the owned qty: proceeds of selling it into the entry book.
                bEntryCents: qty > 0 ? grossProceeds(pos.entryBook.yesBids, qty) : null,
                // Current mark, only from a fresh book (stale data is not a zero mark).
                bNowCents: qty > 0 && fresh ? grossProceeds(book.yesBids, qty) : null,
                exit: pos.exit,
              }
            : null,
          signal: sig ?? null,
          bookFresh: fresh,
          openOrders,
        },
      ];
    }),
  );
}

export interface Snapshot {
  fixture: string;
  atMs: Ms;
  at: string;
  mode: EngineState["mode"];
  riskHalted: boolean;
  needsResume: boolean;
  entryBlockers: string[];
  day: ReturnType<typeof daySummary>;
  pastDays: EngineState["pastDays"];
  tickers: ReturnType<typeof tickerSummaries>;
  state: Omit<EngineState, "trace">;
  trace: TraceEntry[];
}

export function buildSnapshot(fixture: string, state: EngineState, now: Ms, profile: Profile = PROFILE): Snapshot {
  const { trace, ...rest } = state;
  return {
    fixture,
    atMs: now,
    at: new Date(now).toISOString(),
    mode: state.mode,
    riskHalted: state.riskHalted,
    needsResume: state.needsResume,
    entryBlockers: entryBlockers(state, now, profile),
    day: daySummary(state, now, profile),
    pastDays: state.pastDays,
    tickers: tickerSummaries(state, now, profile),
    state: rest,
    trace,
  };
}

/** One audit record per line for out/trace.jsonl. */
export function traceLine(t: TraceEntry): string {
  return JSON.stringify({
    n: t.n,
    at: new Date(t.atMs).toISOString(),
    decision: t.kind,
    reason: t.reason,
    eventId: t.eventId ?? null,
    ticker: t.ticker ?? null,
    command: t.command ?? null,
    values: t.detail ?? null,
  });
}
