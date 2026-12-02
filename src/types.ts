// Shared types for the engine: input events, output commands, modes and durable state.
// Everything in EngineState is plain JSON (records and arrays, no Map/Set/Date/class instances)
// so save/load is JSON.stringify / JSON.parse.

/** Integer cents. */
export type Cents = number;
/** Epoch milliseconds, UTC. */
export type Ms = number;
export type Ticker = string;
export type GameId = string;
export type OrderId = string;
export type IntentId = string;

/** One book level: [priceCents, quantity in whole contracts]. */
export type PriceLevel = readonly [priceCents: Cents, qty: number];

// ---------------------------------------------------------------------------------------------
// Input events
//
// Shapes follow the brief's suggested contract (page 3) with these documented changes:
//  - every event has a `kind` discriminator so one stream can carry all event types;
//  - OrderOutcome adds ACCEPTED (an ack, which is explicitly not a fill) and reports the
//    exchange's cumulative filledQty so a TERMINAL outcome can be reconciled against fills;
//  - OperatorAction, ExternalFlow and Valuation carry an id and a timestamp;
//  - ExternalFlow and Valuation are added for the loss formula's F and L inputs.
// ---------------------------------------------------------------------------------------------

export interface TradeEvent {
  kind: "TRADE";
  id: string; // unique event ID; duplicates are ignored
  ticker: Ticker; // contract the trade happened on
  gameId: GameId; // canonical game the contract belongs to
  seq: number; // per-stream sequence number; must strictly increase
  executedAtMs: Ms; // exchange execution time; future values are rejected
  receivedAtMs: Ms; // when we received it (for staleness)
  priceCents: Cents; // trade price, 1..99
}

export interface BookEvent {
  kind: "BOOK";
  id: string; // unique event ID
  ticker: Ticker;
  seq: number; // per-stream sequence number
  executedAtMs: Ms; // exchange snapshot time
  receivedAtMs: Ms;
  yesBids: PriceLevel[]; // bids to buy YES; we SELL into these
  noBids: PriceLevel[]; // bids to buy NO; YES ask = 100 - NO bid, we BUY from these
}

export type Side = "BUY" | "SELL";

export interface FillEvent {
  kind: "FILL";
  fillId: string; // stable fill ID; a repeated fillId must not change state twice
  orderId: OrderId; // order this fill belongs to
  side: Side;
  qty: number; // contracts filled in this report (> 0)
  priceCents: Cents; // execution price per contract
  feeCents: Cents; // fee for this fill (mock: 1 cent per contract)
  executedAtMs: Ms;
  receivedAtMs: Ms;
}

export type OutcomeStatus = "ACCEPTED" | "TERMINAL" | "UNKNOWN";

export interface OrderOutcomeEvent {
  kind: "ORDER_OUTCOME";
  id: string; // unique event ID
  orderId: OrderId;
  status: OutcomeStatus; // ACCEPTED = ack only; TERMINAL = no more fills; UNKNOWN = can't tell
  filledQty?: number; // exchange-reported cumulative filled qty (TERMINAL only)
  receivedAtMs: Ms;
}

export type OperatorActionKind = "START" | "PAUSE" | "STOP" | "RESUME" | "DEMO" | "CLEAR_RISK_HALT";

export interface OperatorActionEvent {
  kind: "OPERATOR";
  id: string;
  action: OperatorActionKind;
  actor?: string; // who acted (default "operator"); traced on every transition
  atMs: Ms;
}

/** External net allocated flow F (deposit > 0, withdrawal < 0). Cash moves by the same amount. */
export interface ExternalFlowEvent {
  kind: "EXTERNAL_FLOW";
  id: string;
  amountCents: Cents;
  atMs: Ms;
}

/** Conservative net liquidation value L of held positions, supplied by fixtures. */
export interface ValuationEvent {
  kind: "VALUATION";
  id: string;
  liquidationValueCents: Cents;
  atMs: Ms;
}

export type EngineEvent =
  | TradeEvent
  | BookEvent
  | FillEvent
  | OrderOutcomeEvent
  | OperatorActionEvent
  | ExternalFlowEvent
  | ValuationEvent;

// ---------------------------------------------------------------------------------------------
// Output commands (simulated writes; the engine returns them, the mock adapter executes them)
// ---------------------------------------------------------------------------------------------

export interface BuyIocCommand {
  kind: "BUY_IOC";
  intentId: IntentId;
  orderId: OrderId; // engine-assigned, stable, so outcomes/fills can be matched after restart
  ticker: Ticker;
  gameId: GameId;
  qty: number;
  limitCents: Cents; // always the 80-cent cap
}

export interface SellIocCommand {
  kind: "SELL_IOC";
  intentId: IntentId;
  orderId: OrderId;
  ticker: Ticker;
  qty: number; // never more than verified owned quantity
  limitCents: Cents; // floor = max(1, fresh best YES bid - 2)
}

export interface CancelCommand {
  kind: "CANCEL";
  orderId: OrderId;
  ticker: Ticker;
}

export type Command = BuyIocCommand | SellIocCommand | CancelCommand;

// ---------------------------------------------------------------------------------------------
// Modes
// ---------------------------------------------------------------------------------------------

/**
 * LIVE      guarded buys and verified exits (simulated)
 * EXIT_ONLY no buys; cancel/reconcile pending buys; exits continue
 * OFF       no write commands at all, not even cancels
 * DEMO      separate ledger; never manages production state
 * STOPPING  only cancel/reconcile existing orders; no new buy or sell
 */
export type Mode = "LIVE" | "EXIT_ONLY" | "OFF" | "DEMO" | "STOPPING";

// ---------------------------------------------------------------------------------------------
// Durable engine state
// ---------------------------------------------------------------------------------------------

/** A book snapshot kept in state (latest book per ticker, and the entry reference book). */
export interface BookSnapshot {
  eventId: string; // ID of the BookEvent it came from
  seq: number;
  executedAtMs: Ms;
  receivedAtMs: Ms;
  yesBids: PriceLevel[];
  noBids: PriceLevel[];
}

export interface DayLedger {
  localDay: string; // "YYYY-MM-DD" local day (configured timezone) this ledger belongs to
  openingCashDCents: Cents; // D, frozen at day open; deposits/sales never change it
  openingEquityE0Cents: Cents; // E0, frozen at day open
  cashCents: Cents; // C, actual cash now (reservations are NOT subtracted here)
  externalFlowsCents: Cents; // F, net external allocations today (counted in the loss formula)
  liquidationValueCents: Cents | null; // L, latest supplied conservative valuation; null = none yet
  valuationAtMs: Ms | null; // when L was supplied; L is valid only while fresh and no fill changed positions since
  filledBuysToday: number; // buy orders with at least one positive fill today (max 100)
  grossBuySpendCents: Cents; // total buy debits today incl. fees; sales never reduce it
  carriedReservationsCents: Cents; // open buy reservations carried in from the previous day at open
  baselineVerified: boolean; // valid local-midnight baseline; false = no new entries all day (never set later)
}

/** Money and a quota slot held for a buy order until it is filled or confirmed finished. */
export interface Reservation {
  orderId: OrderId; // the buy order holding this reservation
  ticker: Ticker;
  gameId: GameId;
  originalMaxDebitCents: Cents; // qty * (80 cap + fee) at submission
  remainingCents: Cents; // part not yet replaced by verified fills; released only on confirmation
  holdsEntrySlot: boolean; // true until the first positive fill (becomes a count) or terminal zero-fill
}

export type OrderStatus =
  | "SENDING" // recorded (and persisted write-ahead) before send; nothing heard back yet
  | "ACCEPTED" // acknowledged (or a fill arrived, proving the exchange has it); an ack is not a fill
  | "TERMINAL" // finished; no more fills will come
  | "UNKNOWN"; // status can't be determined; blocks re-entry / duplicate sells until reconciled

/** One intent = one order (one-shot IOC). Buys are entries; sells are exits. */
export interface Order {
  orderId: OrderId;
  intentId: IntentId;
  side: Side;
  ticker: Ticker;
  gameId: GameId;
  qty: number; // requested quantity
  limitCents: Cents;
  status: OrderStatus;
  filledQty: number; // sum of applied fill quantities
  filledNotionalCents: Cents; // sum of qty * price over applied fills
  feesCents: Cents; // sum of applied fill fees
  fillIds: string[]; // fills applied to this order
  createdAtMs: Ms;
  terminalAtMs: Ms | null; // when it became TERMINAL (exit retry timer starts here)
  entryBook: BookSnapshot | null; // buys: fresh pre-submission book (becomes the position's stop reference)
  reportedFilledQty: number | null; // filledQty from the TERMINAL outcome; fills may still be in transit
  cancelRequestedAtMs: Ms | null; // when a CANCEL was sent (EXIT_ONLY/STOPPING); never sent twice
  firstFillExecAtMs: Ms | null; // earliest execution time among applied fills (dates the buy count)
  countedDay: string | null; // local day this buy is counted on (its earliest actual fill date)
}

/** Latched exit state; once triggered it stays triggered through rebounds and restarts. */
export interface ExitState {
  latched: boolean; // stop triggered; keep selling until flat
  latchedAtMs: Ms | null;
  activeSellOrderId: OrderId | null; // sell in flight (SENT/ACCEPTED/UNKNOWN); blocks another sell
  lastSellTerminalAtMs: Ms | null; // for the 2-second retry wait after a partial exit
  alertedAtMs: Ms | null; // first blocked/uncertain attempt of this exit intent (EXIT_ALERT), once
  urgentAtMs: Ms | null; // still unresolved 30 s after the alert (EXIT_URGENT), once
}

export interface Position {
  ticker: Ticker;
  gameId: GameId;
  entryOrderId: OrderId; // buy order that opened this position
  qty: number; // verified bot-owned contracts (from applied fills only)
  costCents: Cents; // remaining entry cost (price * qty) of held contracts
  feesCents: Cents; // remaining entry fees of held contracts
  exitFeesCents: Cents; // fees paid on sells so far
  realizedPnlCents: Cents; // sell proceeds - sell fees - entry cost/fees of the contracts sold
  entryBook: BookSnapshot; // fresh pre-submission book: the fixed stop reference
  entryQty: number; // total filled entry quantity; B_entry is computed for this quantity
  entryProceedsCents: Cents; // B_entry gross proceeds: selling entryQty into entryBook's YES bids
  exit: ExitState;
}

/** Per-ticker entry-signal state. */
export interface SignalState {
  lastTradePriceCents: Cents | null; // previous accepted trade price; crossing needs < 80 then >= 80
  armedUntilMs: Ms | null; // arm expiry (low trade's execution time + 60s); null = not armed
  armedByTradeId: string | null; // trade that set/renewed the arm
  consumed: boolean; // the current arm already produced a crossing (bought or skipped)
  cooldownUntilMs: Ms | null; // no arming before this time; a new low is required afterwards
}

export type TraceKind = "COMMAND" | "SKIP" | "BLOCK" | "IGNORE" | "SIGNAL" | "STATE";

export type ReasonCode =
  // event intake (event ignored)
  | "DUPLICATE_EVENT"
  | "DUPLICATE_FILL"
  | "OUT_OF_ORDER"
  | "FUTURE_TIMESTAMP"
  | "STALE"
  | "UNHANDLED_EVENT" // event type not implemented yet
  | "FILL_INVALID" // bad qty/price/fee
  | "FILL_UNKNOWN_ORDER" // no such order
  | "FILL_WRONG_SIDE" // fill side differs from the order side
  | "OVERFILL" // fill would exceed the order quantity
  | "FILL_EXCEEDS_POSITION" // sell fill larger than the owned quantity
  | "OUTCOME_UNKNOWN_ORDER"
  | "OUTCOME_INVALID" // e.g. TERMINAL without filledQty, or filledQty > order qty
  | "OUTCOME_IGNORED" // e.g. UNKNOWN/ACCEPTED after the order is already TERMINAL
  // signal
  | "ARMED"
  | "ARM_RENEWED"
  | "IN_COOLDOWN"
  | "ARM_CONSUMED"
  | "NOT_ARMED"
  | "ARM_EXPIRED"
  | "CROSSING"
  // entry guards (skip), in the order they are checked
  | "MODE_NOT_LIVE"
  | "RISK_HALTED"
  | "NEEDS_RESUME"
  | "ACTIVE_INTENT_OR_POSITION"
  | "NO_FRESH_BOOK"
  | "NO_ASK"
  | "ASK_ABOVE_CAP"
  | "SIZE_ZERO"
  | "INSUFFICIENT_SELL_DEPTH"
  | "ENTRY_LIMIT_REACHED"
  // orders and fills
  | "BUY_SENT"
  | "SELL_SENT"
  | "CANCEL_SENT"
  | "FILL_APPLIED"
  | "ORDER_ACCEPTED"
  | "ORDER_TERMINAL"
  | "ORDER_UNKNOWN"
  | "RESERVATION_RELEASED"
  | "AWAITING_FILLS" // TERMINAL reported more fills than recorded; that part stays reserved
  | "TERMINAL_FILL_MISMATCH" // TERMINAL reported fewer fills than applied; applied fills are kept
  // exits
  | "EXIT_TRIGGERED" // B(q) < B_entry(q): exit latched
  | "EXIT_BLOCKED_NO_BID" // latched, but the fresh book has no YES bids
  | "EXIT_BLOCKED_STALE" // latched, but the stored book is stale or missing
  | "EXIT_BLOCKED_UNKNOWN" // a sell on this contract is UNKNOWN; no further sells until reconciled
  | "EXIT_RETRY_WAIT" // less than 2 s since the last sell went TERMINAL
  | "EXIT_SELL_PENDING" // a sell is still in flight
  | "MODE_BLOCKS_SELL"
  | "POSITION_CLOSED"
  // ledger, modes and risk
  | "EXTERNAL_FLOW_APPLIED"
  | "VALUATION_APPLIED"
  | "MODE_CHANGED"
  | "MODE_TRANSITION_REJECTED"
  | "MODE_UNCHANGED"
  | "LOSS_HALT"
  | "RESUMED"
  | "RECOVERED" // engine rebuilt from saved state; unresolved orders listed
  | "DAY_ROLLOVER"
  | "NO_VALID_BASELINE" // entry guard: no valid local-midnight baseline for today (blocks the whole day)
  | "DATA_HALT" // entry guard: positions held but no valid valuation (missing/stale/older than a fill)
  | "LATE_FILL_DATED" // fill executed on an earlier local day: booked to that day's dated ledger
  | "BUY_COUNT_REDATED" // a later-arriving fill executed earlier moved the buy count to its date
  | "ARM_RESET" // entry arming cleared (restart, pause, stop, rollover, stale data)
  | "EXIT_ALERT" // first blocked/uncertain attempt of an exit intent
  | "EXIT_URGENT" // that exit still unresolved 30 s later
  | "RISK_HALT_CLEARED" // next-day explicit owner re-enable, all conditions met
  | "RISK_HALT_CLEAR_REJECTED"; // CLEAR_RISK_HALT refused (same day, or a condition not met)

/** One line of the audit trace: what happened and why. */
export interface TraceEntry {
  n: number; // running index within the trace
  atMs: Ms; // engine clock time
  kind: TraceKind;
  reason: ReasonCode;
  eventId?: string; // input event that caused it
  ticker?: Ticker;
  command?: Command; // set when kind = COMMAND
  detail?: Record<string, string | number | boolean | null>; // numbers behind the decision
}

export interface EngineState {
  schemaVersion: 1; // bump if the saved shape changes
  mode: Mode; // current operating mode
  riskHalted: boolean; // loss halt latched; only CLEAR_RISK_HALT on a later local day may clear it
  riskHaltedDay: string | null; // local day the current halt was latched
  needsResume: boolean; // set after load/recovery; new entries wait for an explicit RESUME
  day: DayLedger; // today's frozen D/E0, cash, flows, counts and spend
  reservations: Record<OrderId, Reservation>; // money + slots held for unresolved buys
  orders: Record<OrderId, Order>; // every order this day, with status and applied fills
  positions: Record<Ticker, Position>; // held positions, one per contract
  signals: Record<Ticker, SignalState>; // entry-signal state per contract
  books: Record<Ticker, BookSnapshot>; // latest accepted book per contract
  lastSeq: Record<string, number>; // last accepted seq per stream ("TRADE:<ticker>", "BOOK:<ticker>")
  seenEventIds: Record<string, true>; // processed event IDs (duplicate/replay protection)
  seenFillIds: Record<string, true>; // applied fill IDs (a fill can never apply twice)
  nextId: number; // counter for deterministic intent/order IDs
  timezone: string; // IANA timezone for local-day boundaries (frozen in state; default UTC)
  lastPositionChangeAtMs: Ms | null; // last fill that changed a position (invalidates older valuations)
  trace: TraceEntry[]; // audit trace of commands and skip/block reasons
  pastDays: Record<string, DayLedger>; // dated ledgers of earlier local days (late fills still correct them)
}
