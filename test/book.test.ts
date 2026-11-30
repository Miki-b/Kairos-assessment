import { describe, expect, it } from "vitest";
import {
  bestYesAsk,
  bestYesBid,
  depthFloorCents,
  grossProceeds,
  isFresh,
  qualifyingYesDepth,
  yesAsks,
} from "../src/book.js";
import type { PriceLevel } from "../src/types.js";

const TOL = 2;

describe("T2 reference book: YES bid 79x10, NO bid 20x10", () => {
  const yesBids: PriceLevel[] = [[79, 10]];
  const noBids: PriceLevel[] = [[20, 10]];

  it("derives YES ask 80x10 from the NO bid", () => {
    expect(yesAsks(noBids)).toEqual([[80, 10]]);
    expect(bestYesAsk(noBids)).toBe(80);
  });

  it("has best YES bid 79, depth floor 77 and qualifying depth 10", () => {
    expect(bestYesBid(yesBids)).toBe(79);
    expect(depthFloorCents(yesBids, TOL)).toBe(77);
    expect(qualifyingYesDepth(yesBids, TOL)).toBe(10);
  });

  it("gross proceeds for 6 contracts = 474", () => {
    expect(grossProceeds(yesBids, 6)).toBe(474);
  });
});

describe("yesAsks", () => {
  it("maps each NO bid to 100 - price, cheapest first, and merges duplicate levels", () => {
    expect(
      yesAsks([
        [15, 3],
        [20, 5],
        [20, 2],
      ]),
    ).toEqual([
      [80, 7],
      [85, 3],
    ]);
  });

  it("drops zero/negative quantities and invalid prices", () => {
    expect(
      yesAsks([
        [20, 0],
        [21, -1],
        [0, 5],
        [100, 5],
        [22, 1.5],
      ]),
    ).toEqual([]);
    expect(bestYesAsk([])).toBeNull();
  });
});

describe("bestYesBid", () => {
  it("returns the highest positive-quantity bid regardless of input order", () => {
    expect(
      bestYesBid([
        [70, 1],
        [79, 0],
        [78, 4],
      ]),
    ).toBe(78);
  });

  it("returns null with no bids", () => {
    expect(bestYesBid([])).toBeNull();
  });
});

describe("qualifyingYesDepth", () => {
  it("counts only levels at or above max(1, best - 2)", () => {
    const bids: PriceLevel[] = [
      [79, 3],
      [78, 2],
      [77, 1],
      [76, 50],
    ];
    expect(qualifyingYesDepth(bids, TOL)).toBe(6);
  });

  it("floors the threshold at 1 cent", () => {
    const bids: PriceLevel[] = [
      [2, 4],
      [1, 5],
    ];
    expect(depthFloorCents(bids, TOL)).toBe(1);
    expect(qualifyingYesDepth(bids, TOL)).toBe(9);
  });

  it("is 0 with no bids", () => {
    expect(depthFloorCents([], TOL)).toBeNull();
    expect(qualifyingYesDepth([], TOL)).toBe(0);
  });
});

describe("grossProceeds (B as gross cents)", () => {
  const bids: PriceLevel[] = [
    [75, 2],
    [79, 3],
  ];

  it("walks the bids best price first", () => {
    expect(grossProceeds(bids, 4)).toBe(3 * 79 + 1 * 75);
  });

  it("gives unfillable quantity zero proceeds", () => {
    expect(grossProceeds(bids, 10)).toBe(3 * 79 + 2 * 75);
    expect(grossProceeds([], 5)).toBe(0);
  });

  it("is 0 for q = 0 and rejects non-integer or negative q", () => {
    expect(grossProceeds(bids, 0)).toBe(0);
    expect(() => grossProceeds(bids, -1)).toThrow();
    expect(() => grossProceeds(bids, 1.5)).toThrow();
  });
});

describe("isFresh", () => {
  it("is fresh up to and including the max age", () => {
    expect(isFresh(10_000, 10_000, 2_000)).toBe(true);
    expect(isFresh(10_000, 12_000, 2_000)).toBe(true);
    expect(isFresh(10_000, 12_001, 2_000)).toBe(false);
  });

  it("rejects future execution timestamps", () => {
    expect(isFresh(10_001, 10_000, 2_000)).toBe(false);
  });
});
