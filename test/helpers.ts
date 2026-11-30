// Test harness: an engine on a TestClock plus builders that assign event IDs and per-stream
// sequence numbers automatically. Each send sets the clock first, then handles the event.

import { TestClock } from "../src/clock.js";
import { Engine, type HandleResult } from "../src/engine.js";
import { createInitialState, type InitialStateOptions } from "../src/state.js";
import type { BookEvent, EngineEvent, EngineState, PriceLevel, TradeEvent } from "../src/types.js";

export const T0 = Date.UTC(2026, 10, 30, 12, 0, 0);
export const TICKER = "MKT-A";
export const GAME = "GAME-1";

/** The T2 reference book: YES bid 79x10, NO bid 20x10 (so YES ask 80x10). */
export const GOOD_YES: PriceLevel[] = [[79, 10]];
export const GOOD_NO: PriceLevel[] = [[20, 10]];

interface MarketOpts {
  at?: number; // clock time when the event is handled (default: current clock)
  executedAtMs?: number; // default: same as `at`
  ticker?: string;
  id?: string;
  seq?: number;
}

export class Harness {
  readonly clock = new TestClock(T0);
  readonly engine: Engine;
  private seqs: Record<string, number> = {};
  private n = 0;

  constructor(opts: Partial<InitialStateOptions> = {}) {
    this.engine = new Engine(this.clock, createInitialState({ dayUtc: "2026-11-30", mode: "LIVE", ...opts }));
  }

  get state(): EngineState {
    return this.engine.state;
  }

  send(event: EngineEvent, at = this.clock.now()): HandleResult {
    this.clock.set(at);
    return this.engine.handle(event);
  }

  trade(priceCents: number, o: MarketOpts & { gameId?: string } = {}): HandleResult {
    const at = o.at ?? this.clock.now();
    const ticker = o.ticker ?? TICKER;
    const event: TradeEvent = {
      kind: "TRADE",
      id: o.id ?? `trade-${++this.n}`,
      ticker,
      gameId: o.gameId ?? GAME,
      seq: o.seq ?? this.nextSeq(`TRADE:${ticker}`),
      executedAtMs: o.executedAtMs ?? at,
      receivedAtMs: at,
      priceCents,
    };
    return this.send(event, at);
  }

  book(yesBids: PriceLevel[] = GOOD_YES, noBids: PriceLevel[] = GOOD_NO, o: MarketOpts = {}): HandleResult {
    const at = o.at ?? this.clock.now();
    const ticker = o.ticker ?? TICKER;
    const event: BookEvent = {
      kind: "BOOK",
      id: o.id ?? `book-${++this.n}`,
      ticker,
      seq: o.seq ?? this.nextSeq(`BOOK:${ticker}`),
      executedAtMs: o.executedAtMs ?? at,
      receivedAtMs: at,
      yesBids,
      noBids,
    };
    return this.send(event, at);
  }

  /** Commands emitted over the engine's whole life, from the audit trace. */
  allCommands() {
    return this.state.trace.flatMap((t) => (t.command ? [t.command] : []));
  }

  private nextSeq(stream: string): number {
    this.seqs[stream] = (this.seqs[stream] ?? 0) + 1;
    return this.seqs[stream];
  }
}

export const reasons = (r: HandleResult) => r.trace.map((t) => t.reason);
