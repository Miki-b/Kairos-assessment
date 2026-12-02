// Fixture format for the replay runner. A fixture is plain JSON: a starting ledger/mode and an
// ordered list of steps. Every step has `at` (the receive time; the engine clock is set to it).
// Event IDs, per-stream sequence numbers and fill IDs are generated deterministically when absent,
// so a fixture can be typed by hand.

import type { ScriptStep } from "../exchange/mock-exchange.js";
import type { Mode, OperatorActionKind, PriceLevel } from "../types.js";

export interface FixtureConfig {
  localDay?: string; // default: local date of the first step
  timezone?: string; // IANA zone for day boundaries; default "UTC"
  openingCashDCents?: number; // default 50000
  openingEquityE0Cents?: number; // default 50000
  cashCents?: number; // default D
  mode?: Mode; // default OFF
}

/** Timestamps: ISO strings ("2026-11-30T14:00:00.000Z") or epoch ms. */
export type Time = string | number;

interface Base {
  at: Time; // receive time; the engine clock is set to this before the step runs
  note?: string; // free text for readers; ignored by the runner
}

export type FixtureStep =
  | (Base & { type: "TRADE"; ticker: string; gameId: string; priceCents: number; executedAt?: Time; id?: string; seq?: number })
  | (Base & { type: "BOOK"; ticker: string; yesBids: PriceLevel[]; noBids: PriceLevel[]; executedAt?: Time; id?: string; seq?: number })
  | (Base & {
      type: "FILL";
      orderId: string;
      side: "BUY" | "SELL";
      qty: number;
      priceCents: number;
      feeCents?: number; // default 1 per contract
      executedAt?: Time;
      fillId?: string;
    })
  | (Base & { type: "TERMINAL"; orderId: string; filledQty: number; id?: string })
  | (Base & { type: "UNKNOWN" | "ACCEPTED"; orderId: string; id?: string })
  | (Base & { type: "EXTERNAL_FLOW"; amountCents: number; id?: string })
  | (Base & { type: "VALUATION"; liquidationValueCents: number; id?: string })
  | (Base & { type: OperatorActionKind; actor?: string; id?: string })
  | (Base & { type: "SCRIPT"; ticker: string; respond: ScriptStep[] }) // mock's answer to the next order on ticker
  | (Base & { type: "RESTART" }); // save, discard the engine, load from file, continue

export interface Fixture {
  name: string;
  description?: string;
  config?: FixtureConfig;
  steps: FixtureStep[];
}

export function toMs(t: Time): number {
  const ms = typeof t === "number" ? t : Date.parse(t);
  if (!Number.isFinite(ms)) throw new Error(`fixture: bad time ${JSON.stringify(t)}`);
  return ms;
}

const STEP_TYPES = new Set([
  "TRADE",
  "BOOK",
  "FILL",
  "TERMINAL",
  "UNKNOWN",
  "ACCEPTED",
  "EXTERNAL_FLOW",
  "VALUATION",
  "START",
  "PAUSE",
  "RESUME",
  "STOP",
  "DEMO",
  "CLEAR_RISK_HALT",
  "SCRIPT",
  "RESTART",
]);

/** Light validation with step-numbered errors; times must not go backwards. */
export function parseFixture(json: unknown): Fixture {
  const f = json as Fixture;
  if (typeof f !== "object" || f === null || typeof f.name !== "string" || !Array.isArray(f.steps)) {
    throw new Error("fixture: expected { name, steps: [...] }");
  }
  let last = -Infinity;
  f.steps.forEach((step, i) => {
    if (!STEP_TYPES.has(step.type)) throw new Error(`fixture step ${i}: unknown type ${JSON.stringify(step.type)}`);
    const at = toMs(step.at);
    if (at < last) throw new Error(`fixture step ${i}: time goes backwards`);
    last = at;
  });
  return f;
}
