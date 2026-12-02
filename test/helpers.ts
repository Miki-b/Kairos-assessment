// Test harness: an engine on a TestClock plus builders that assign event IDs and per-stream
// sequence numbers automatically. Each send sets the clock first, then handles the event.

import { TestClock } from "../src/clock.js";
import { Engine, type EngineOptions, type HandleResult } from "../src/engine.js";
import { MockExchange } from "../src/exchange/mock-exchange.js";
import { createInitialState, type InitialStateOptions } from "../src/state.js";
import type { BookEvent, BookSnapshot, EngineEvent, EngineState, PriceLevel, TradeEvent } from "../src/types.js";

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
  engine: Engine;
  /** Scripted exchange used as the adapter unless engineOpts.adapter is given. */
  exchange: MockExchange;
  private seqs: Record<string, number> = {};
  private n = 0;

  constructor(opts: Partial<InitialStateOptions> = {}, engineOpts: EngineOptions = {}) {
    this.exchange = new MockExchange(this.clock);
    this.engine = new Engine(
      this.clock,
      createInitialState({ localDay: "2026-11-30", mode: "LIVE", ...opts }),
      { adapter: this.exchange, ...engineOpts },
    );
  }

  /** Simulate a process restart: a new engine and a new exchange connection on the given state. */
  restart(state: EngineState, engineOpts: EngineOptions = {}): void {
    this.exchange = new MockExchange(this.clock);
    this.engine = new Engine(this.clock, state, { adapter: this.exchange, ...engineOpts });
    this.engine.recover();
  }

  /** Send a VALUATION (conservative L) at the current clock time. */
  value(liquidationValueCents: number, at = this.clock.now()): HandleResult {
    return this.send({ kind: "VALUATION", id: `val-${++this.n}`, liquidationValueCents, atMs: at }, at);
  }

  /**
   * Buy 6 on `ticker` with the T2 book and fill it fully at 80 (fee 6): position qty 6,
   * cost 480, entry fees 6, B_entry(6) = 474, cash 49,514. Returns with the clock at `at` + 1.
   */
  async openPosition(ticker = TICKER, at = this.clock.now(), gameId = GAME): Promise<void> {
    const orderId = `order-${this.state.nextId}`;
    this.exchange.script(orderId, [
      { type: "FILL", qty: 6, priceCents: 80 },
      { type: "TERMINAL", filledQty: 6 },
    ]);
    await this.enter(ticker, at, gameId);
    await this.deliver();
  }

  /** Arm with a 79 trade and a good book at `at`, then submit an 80 crossing at at+1. */
  async enter(ticker = TICKER, at = this.clock.now(), gameId = GAME): Promise<HandleResult> {
    this.trade(79, { ticker, gameId, at });
    this.book(undefined, undefined, { ticker, at });
    this.clock.set(at + 1);
    return this.engine.submit(this.makeTrade(80, { ticker, gameId, at: at + 1 }));
  }

  /** Deliver every queued exchange response through submit(); returns the reasons per event. */
  async deliver(): Promise<string[][]> {
    const results = await this.exchange.deliverAll(this.engine);
    return results.map(reasons);
  }

  get state(): EngineState {
    return this.engine.state;
  }

  send(event: EngineEvent, at = this.clock.now()): HandleResult {
    this.clock.set(at);
    return this.engine.handle(event);
  }

  /** Build a trade event (assigns id and seq) without sending it. */
  makeTrade(priceCents: number, o: MarketOpts & { gameId?: string } = {}): TradeEvent {
    const at = o.at ?? this.clock.now();
    const ticker = o.ticker ?? TICKER;
    return {
      kind: "TRADE",
      id: o.id ?? `trade-${++this.n}`,
      ticker,
      gameId: o.gameId ?? GAME,
      seq: o.seq ?? this.nextSeq(`TRADE:${ticker}`),
      executedAtMs: o.executedAtMs ?? at,
      receivedAtMs: at,
      priceCents,
    };
  }

  trade(priceCents: number, o: MarketOpts & { gameId?: string } = {}): HandleResult {
    return this.send(this.makeTrade(priceCents, o), o.at ?? this.clock.now());
  }

  /** Build a book event without sending it. */
  makeBook(yesBids: PriceLevel[] = GOOD_YES, noBids: PriceLevel[] = GOOD_NO, o: MarketOpts = {}): BookEvent {
    const at = o.at ?? this.clock.now();
    const ticker = o.ticker ?? TICKER;
    return {
      kind: "BOOK",
      id: o.id ?? `book-${++this.n}`,
      ticker,
      seq: o.seq ?? this.nextSeq(`BOOK:${ticker}`),
      executedAtMs: o.executedAtMs ?? at,
      receivedAtMs: at,
      yesBids,
      noBids,
    };
  }

  book(yesBids: PriceLevel[] = GOOD_YES, noBids: PriceLevel[] = GOOD_NO, o: MarketOpts = {}): HandleResult {
    return this.send(this.makeBook(yesBids, noBids, o), o.at ?? this.clock.now());
  }

  /** Seed a held position (bypassing fills) for ledger/exposure tests. */
  seedPosition(ticker: string, gameId: string, qty: number, costCents: number, feesCents: number): void {
    this.state.positions[ticker] = {
      ticker,
      gameId,
      entryOrderId: `seed-${ticker}`,
      qty,
      costCents,
      feesCents,
      exitFeesCents: 0,
      realizedPnlCents: 0,
      entryBook: SEED_BOOK,
      entryQty: qty,
      entryProceedsCents: 0,
      exit: { latched: false, latchedAtMs: null, activeSellOrderId: null, lastSellTerminalAtMs: null, alertedAtMs: null, urgentAtMs: null },
    };
  }

  /** Seed an unresolved buy order with its reservation (holding an entry slot). */
  seedPendingBuy(orderId: string, ticker: string, gameId: string, reservedCents: number): void {
    this.state.reservations[orderId] = {
      orderId,
      ticker,
      gameId,
      originalMaxDebitCents: reservedCents,
      remainingCents: reservedCents,
      holdsEntrySlot: true,
    };
    this.state.orders[orderId] = {
      orderId,
      intentId: `seed-${orderId}`,
      side: "BUY",
      ticker,
      gameId,
      qty: Math.floor(reservedCents / 81),
      limitCents: 80,
      status: "ACCEPTED",
      filledQty: 0,
      filledNotionalCents: 0,
      feesCents: 0,
      fillIds: [],
      createdAtMs: T0,
      terminalAtMs: null,
      entryBook: SEED_BOOK,
      reportedFilledQty: null,
      cancelRequestedAtMs: null,
      firstFillExecAtMs: null,
      countedDay: null,
    };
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

const SEED_BOOK: BookSnapshot = {
  eventId: "seed-book",
  seq: 0,
  executedAtMs: T0,
  receivedAtMs: T0,
  yesBids: GOOD_YES,
  noBids: GOOD_NO,
};

export const reasons = (r: HandleResult) => r.trace.map((t) => t.reason);
