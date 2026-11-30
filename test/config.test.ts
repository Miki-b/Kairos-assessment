import { describe, expect, it } from "vitest";
import { DEFAULT_LIMITS, PROFILE, limitsFor, pctOf } from "../src/config.js";
import { TestClock } from "../src/clock.js";

describe("config", () => {
  it("derives the page-2 limits in integer cents", () => {
    expect(PROFILE.openingCashDCents).toBe(50_000);
    expect(PROFILE.openingEquityE0Cents).toBe(50_000);
    expect(DEFAULT_LIMITS).toEqual({
      maxBuyDebitCents: 500,
      lossHaltCents: 2_500,
      totalExposureCapCents: 10_000,
      perGameExposureCapCents: 1_000,
    });
  });

  it("floors fractional percentages", () => {
    expect(pctOf(12_345, 100)).toBe(123); // 123.45 -> 123
    expect(limitsFor(12_345, 12_345).lossHaltCents).toBe(617); // 617.25 -> 617
  });

  it("rejects non-integer inputs", () => {
    expect(() => pctOf(10.5, 100)).toThrow();
  });
});

describe("TestClock", () => {
  it("only moves when told to", () => {
    const clock = new TestClock(1_000);
    expect(clock.now()).toBe(1_000);
    clock.advance(2_000);
    expect(clock.now()).toBe(3_000);
    clock.set(500);
    expect(clock.now()).toBe(500);
    expect(() => clock.advance(-1)).toThrow();
  });
});
