import { describe, expect, it } from "vitest";
import { filterTrace, NO_FILTER } from "../panel/src/filter.js";
import { formatCents } from "../panel/src/format.js";
import type { TraceEntry } from "../src/types.js";

describe("panel: formatCents", () => {
  it("formats integer cents as dollars with cents", () => {
    expect(formatCents(49_332)).toBe("$493.32");
    expect(formatCents(5)).toBe("$0.05");
    expect(formatCents(0)).toBe("$0.00");
    expect(formatCents(-20)).toBe("-$0.20");
    expect(formatCents(123_456_789)).toBe("$1,234,567.89");
    expect(formatCents(null)).toBe("—");
  });
});

describe("panel: filterTrace", () => {
  const trace: TraceEntry[] = [
    { n: 0, atMs: 0, kind: "COMMAND", reason: "BUY_SENT", ticker: "A", detail: { qty: 6 } },
    { n: 1, atMs: 1, kind: "SKIP", reason: "ASK_ABOVE_CAP", ticker: "B", detail: { askCents: 82 } },
    { n: 2, atMs: 2, kind: "STATE", reason: "LOSS_HALT", detail: { loss: 2500 } },
  ];
  const ns = (f: Parameters<typeof filterTrace>[1]) => filterTrace(trace, f).map((t) => t.n);

  it("filters by category, ticker and case-insensitive text (reason or values)", () => {
    expect(ns(NO_FILTER)).toEqual([0, 1, 2]);
    expect(ns({ ...NO_FILTER, kind: "SKIP" })).toEqual([1]);
    expect(ns({ ...NO_FILTER, ticker: "A" })).toEqual([0]);
    expect(ns({ ...NO_FILTER, text: "loss_halt" })).toEqual([2]);
    expect(ns({ ...NO_FILTER, text: "askcents" })).toEqual([1]);
    expect(ns({ kind: "COMMAND", ticker: "B", text: "" })).toEqual([]);
  });
});
