// Event-driven strategy engine. handle(event) mutates state and returns the commands it wants
// the (mock) exchange to execute plus the trace lines it wrote. No I/O, no real time.

import type { Clock } from "./clock.js";
import { PROFILE, limitsFor, type Profile } from "./config.js";
import { bestYesAsk, isFresh, qualifyingYesDepth } from "./book.js";
import { applyTrade, newSignal, startCooldown } from "./signal.js";
import { RecordingAdapter, type ExchangeAdapter } from "./exchange/adapter.js";
import { onFill, onOrderOutcome, type OrderCtx } from "./orders.js";
import { SerialQueue } from "./serial-queue.js";
import { pendingEntrySlots, planEntrySize, type SizingPlan } from "./sizing.js";
import type {
  BookEvent,
  BookSnapshot,
  Command,
  EngineEvent,
  EngineState,
  ReasonCode,
  TraceEntry,
  TraceKind,
  TradeEvent,
} from "./types.js";

export interface HandleResult {
  commands: Command[];
  trace: TraceEntry[];
}

type TraceExtra = Omit<TraceEntry, "n" | "atMs" | "kind" | "reason">;

export interface EngineOptions {
  profile?: Profile;
  adapter?: ExchangeAdapter; // receives commands from submit(); default records them only
}

export class Engine {
  private out: HandleResult = { commands: [], trace: [] };
  private readonly profile: Profile;
  private readonly adapter: ExchangeAdapter;
  private readonly queue = new SerialQueue();

  constructor(
    private readonly clock: Clock,
    public state: EngineState,
    opts: EngineOptions = {},
  ) {
    this.profile = opts.profile ?? PROFILE;
    this.adapter = opts.adapter ?? new RecordingAdapter();
  }

  /**
   * The safe admission boundary. Events are processed one at a time through a serial queue:
   * the guards, sizing, reservation and order record all happen synchronously inside handle(),
   * and only then are the commands sent to the adapter (which may await). The next event does
   * not start until this one's dispatch has finished.
   *
   * If the adapter throws, the order stays SENT and its reservation stays held (never released
   * on a guess); it must be reconciled through a later ORDER_OUTCOME.
   */
  submit(event: EngineEvent): Promise<HandleResult> {
    return this.queue.run(async () => {
      const result = this.handle(event);
      for (const command of result.commands) await this.adapter.send(command);
      return result;
    });
  }

  /**
   * Synchronous core: mutates state and returns commands without sending them. Safe on its own
   * only when callers never interleave it with async work; production callers use submit().
   */
  handle(event: EngineEvent): HandleResult {
    this.out = { commands: [], trace: [] };
    if (this.accept(event)) this.dispatch(event);
    return this.out;
  }

  // --- intake -------------------------------------------------------------------------------

  /** Returns true if the event passes intake checks; records it as seen if so. */
  private accept(event: EngineEvent): boolean {
    if (event.kind === "FILL") {
      // Fills are deduplicated by fillId; onFill marks a fill as seen only once it is applied.
      if (this.state.seenFillIds[event.fillId]) {
        this.note("IGNORE", "DUPLICATE_FILL", { eventId: event.fillId, detail: { orderId: event.orderId } });
        return false;
      }
      return true;
    }
    const id = event.id;
    if (this.state.seenEventIds[id]) {
      this.note("IGNORE", "DUPLICATE_EVENT", { eventId: id });
      return false;
    }
    // Ordering and freshness apply to market data only. A late fill or outcome is still a
    // fact about our own order and must never be dropped for being "stale".
    if (event.kind === "TRADE" || event.kind === "BOOK") {
      if (!this.marketDataOk(event)) return false;
      this.state.lastSeq[streamKey(event)] = event.seq;
    }
    this.state.seenEventIds[id] = true;
    return true;
  }

  private marketDataOk(event: TradeEvent | BookEvent): boolean {
    const now = this.clock.now();
    const base = { eventId: event.id, ticker: event.ticker };
    const last = this.state.lastSeq[streamKey(event)];
    if (last !== undefined && event.seq <= last) {
      this.note("IGNORE", "OUT_OF_ORDER", { ...base, detail: { seq: event.seq, lastSeq: last } });
      return false;
    }
    if (event.executedAtMs > now) {
      this.note("IGNORE", "FUTURE_TIMESTAMP", { ...base, detail: { executedAtMs: event.executedAtMs, now } });
      return false;
    }
    const maxAge = event.kind === "TRADE" ? this.profile.maxTradeAgeMs : this.profile.maxBookAgeMs;
    if (now - event.executedAtMs > maxAge) {
      this.note("IGNORE", "STALE", { ...base, detail: { ageMs: now - event.executedAtMs, maxAgeMs: maxAge } });
      return false;
    }
    return true;
  }

  private dispatch(event: EngineEvent): void {
    switch (event.kind) {
      case "TRADE":
        return this.onTrade(event);
      case "BOOK":
        this.state.books[event.ticker] = {
          eventId: event.id,
          seq: event.seq,
          executedAtMs: event.executedAtMs,
          receivedAtMs: event.receivedAtMs,
          yesBids: event.yesBids,
          noBids: event.noBids,
        };
        return;
      case "EXTERNAL_FLOW":
        // Cash and F move together; D and E0 stay frozen for the day.
        this.state.day.cashCents += event.amountCents;
        this.state.day.externalFlowsCents += event.amountCents;
        this.note("STATE", "EXTERNAL_FLOW_APPLIED", { eventId: event.id, detail: { amountCents: event.amountCents } });
        return;
      case "VALUATION":
        this.state.day.liquidationValueCents = event.liquidationValueCents;
        this.note("STATE", "VALUATION_APPLIED", {
          eventId: event.id,
          detail: { liquidationValueCents: event.liquidationValueCents },
        });
        return;
      case "FILL":
        return onFill(this.orderCtx(), event);
      case "ORDER_OUTCOME":
        return onOrderOutcome(this.orderCtx(), event);
      case "OPERATOR":
        if (event.action === "RESUME") {
          // Explicit operator resume after recovery. It never clears a risk halt.
          this.state.needsResume = false;
          this.note("STATE", "RESUMED", { eventId: event.id });
          return;
        }
        // PAUSE and STOP are implemented in step 7.
        this.note("IGNORE", "UNHANDLED_EVENT", { eventId: event.id, detail: { kind: event.kind, action: event.action } });
        return;
    }
  }

  // --- signal and entry ---------------------------------------------------------------------

  private onTrade(trade: TradeEvent): void {
    const sig = this.state.signals[trade.ticker] ?? newSignal();
    const step = applyTrade(sig, trade, this.profile);
    this.state.signals[trade.ticker] = step.next;
    if (step.reason === null) return;

    this.note("SIGNAL", step.reason, {
      eventId: trade.id,
      ticker: trade.ticker,
      detail: { priceCents: trade.priceCents, armedUntilMs: step.next.armedUntilMs },
    });
    if (step.reason === "CROSSING") this.attemptEntry(trade);
  }

  private attemptEntry(trade: TradeEvent): void {
    const result = this.checkEntryGuards(trade);
    if (result.ok) return this.dispatchBuy(trade, result);
    this.note("SKIP", result.reason, {
      eventId: trade.id,
      ticker: trade.ticker,
      ...(result.detail ? { detail: result.detail } : {}),
    });
    const sig = this.state.signals[trade.ticker] ?? newSignal();
    this.state.signals[trade.ticker] = startCooldown(sig, this.clock.now(), this.profile.cooldownMs);
  }

  /** Entry guards, checked in order; the first failure is the skip reason. */
  private checkEntryGuards(trade: TradeEvent): GuardResult {
    const { state, profile } = this;
    const ticker = trade.ticker;
    const now = this.clock.now();

    if (state.mode !== "LIVE") return fail("MODE_NOT_LIVE", { mode: state.mode });
    if (state.riskHalted) return fail("RISK_HALTED");
    if (state.needsResume) return fail("NEEDS_RESUME");

    const busy =
      (state.positions[ticker]?.qty ?? 0) > 0 ||
      Object.values(state.orders).some((o) => o.ticker === ticker && o.status !== "TERMINAL");
    if (busy) return fail("ACTIVE_INTENT_OR_POSITION");

    // Quota: every buy with a positive fill counts once, and every unresolved buy holds a slot.
    const pending = pendingEntrySlots(state);
    if (state.day.filledBuysToday + pending + 1 > profile.maxFilledBuysPerDay) {
      return fail("QUOTA_FULL", {
        filledBuysToday: state.day.filledBuysToday,
        pendingEntrySlots: pending,
        max: profile.maxFilledBuysPerDay,
      });
    }

    const book = state.books[ticker];
    if (!book || !isFresh(book.executedAtMs, now, profile.maxBookAgeMs)) {
      return fail("NO_FRESH_BOOK", { bookAgeMs: book ? now - book.executedAtMs : null });
    }

    const askCents = bestYesAsk(book.noBids);
    if (askCents === null) return fail("NO_ASK");
    if (askCents > profile.buyCapCents) return fail("ASK_ABOVE_CAP", { askCents, capCents: profile.buyCapCents });

    const limits = limitsFor(state.day.openingCashDCents, state.day.openingEquityE0Cents);
    const plan = planEntrySize(state, trade.gameId, book.noBids, profile, limits);
    const planDetail = { qty: plan.qty, binding: plan.binding, ...prefixed("maxQty_", plan.maxQtyBy) };
    if (plan.qty < 1) return fail("SIZE_ZERO", planDetail);

    // Never resize to pass the depth guard: the planned quantity must be fully covered.
    const depth = qualifyingYesDepth(book.yesBids, profile.depthToleranceCents);
    if (depth < plan.qty) return fail("INSUFFICIENT_SELL_DEPTH", { ...planDetail, depth });

    return { ok: true, book, plan, detail: { ...planDetail, depth, askCents } };
  }

  /** Reserve qty * 81 (holding an entry slot), record the order with its entry book, emit BUY_IOC. */
  private dispatchBuy(trade: TradeEvent, ok: GuardOk): void {
    const { state, profile } = this;
    const { ticker, gameId } = trade;
    const n = state.nextId++;
    const intentId = `intent-${n}`;
    const orderId = `order-${n}`;
    const qty = ok.plan.qty;
    const reserve = qty * ok.plan.perContractCents;

    state.reservations[orderId] = {
      orderId,
      ticker,
      gameId,
      originalMaxDebitCents: reserve,
      remainingCents: reserve,
      holdsEntrySlot: true,
    };
    state.orders[orderId] = {
      orderId,
      intentId,
      side: "BUY",
      ticker,
      gameId,
      qty,
      limitCents: profile.buyCapCents,
      status: "SENT",
      filledQty: 0,
      filledNotionalCents: 0,
      feesCents: 0,
      fillIds: [],
      createdAtMs: this.clock.now(),
      terminalAtMs: null,
      entryBook: structuredClone(ok.book),
      reportedFilledQty: null,
    };
    const command: Command = { kind: "BUY_IOC", intentId, orderId, ticker, gameId, qty, limitCents: profile.buyCapCents };
    this.out.commands.push(command);
    this.note("COMMAND", "BUY_SENT", {
      eventId: trade.id,
      ticker,
      command,
      detail: { ...ok.detail, reservedCents: reserve },
    });
  }

  private orderCtx(): OrderCtx {
    return { state: this.state, profile: this.profile, now: this.clock.now(), note: (k, r, e) => this.note(k, r, e) };
  }

  // --- trace --------------------------------------------------------------------------------

  private note(kind: TraceKind, reason: ReasonCode, extra: TraceExtra = {}): void {
    const entry: TraceEntry = { n: this.state.trace.length, atMs: this.clock.now(), kind, reason, ...extra };
    this.state.trace.push(entry);
    this.out.trace.push(entry);
  }
}

type Detail = NonNullable<TraceEntry["detail"]>;
interface GuardOk {
  ok: true;
  book: BookSnapshot;
  plan: SizingPlan;
  detail: Detail;
}
type GuardResult = GuardOk | { ok: false; reason: ReasonCode; detail?: Detail };

function fail(reason: ReasonCode, detail?: Detail): GuardResult {
  return detail ? { ok: false, reason, detail } : { ok: false, reason };
}

function streamKey(event: TradeEvent | BookEvent): string {
  return `${event.kind}:${event.ticker}`;
}

function prefixed(prefix: string, values: Record<string, number | null>): Record<string, number | null> {
  return Object.fromEntries(Object.entries(values).map(([k, v]) => [prefix + k, v]));
}
