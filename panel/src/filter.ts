// Trace filtering for the trace table. Pure so it can be unit tested from the root test suite.

import type { TraceEntry, TraceKind } from "../../src/types.js";

export interface TraceFilter {
  kind: TraceKind | "ALL";
  ticker: string | "ALL";
  text: string; // case-insensitive; matched against reason, ticker, event id and detail values
}

export const NO_FILTER: TraceFilter = { kind: "ALL", ticker: "ALL", text: "" };

export function filterTrace(entries: readonly TraceEntry[], f: TraceFilter): TraceEntry[] {
  const needle = f.text.trim().toLowerCase();
  return entries.filter((e) => {
    if (f.kind !== "ALL" && e.kind !== f.kind) return false;
    if (f.ticker !== "ALL" && e.ticker !== f.ticker) return false;
    if (!needle) return true;
    const haystack = [e.reason, e.ticker ?? "", e.eventId ?? "", JSON.stringify(e.detail ?? {}), JSON.stringify(e.command ?? {})]
      .join(" ")
      .toLowerCase();
    return haystack.includes(needle);
  });
}
