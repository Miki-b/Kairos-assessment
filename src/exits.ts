// Fixed, latched exits. The stop reference is B_entry(q): proceeds of selling q into the stored
// pre-submission entry book. The current mark is B(q): proceeds of selling q into the current,
// fresh book. B(q) < B_entry(q) latches the exit; equality does not. Once latched, the position
// is sold down with IOC sells until flat, no matter how the price moves afterwards.

import { bestYesBid, depthFloorCents, grossProceeds, isFresh } from "./book.js";
import type { EngineCtx } from "./context.js";
import type { Command, Mode, Position, Ticker } from "./types.js";

/** Modes in which a protective sell may be sent. OFF/DEMO/STOPPING never sell. */
const SELL_MODES: ReadonlySet<Mode> = new Set(["LIVE", "EXIT_ONLY"]);

/**
 * Check the stop and, if latched, try to send the next sell. Called on every accepted book or
 * trade for the ticker and after every sell fill/outcome. Exits ignore the buy quota, buy slots
 * and needsResume.
 */
export function checkExit(ctx: EngineCtx, ticker: Ticker): void {
  const { state, profile, now } = ctx;
  const pos = state.positions[ticker];
  if (!pos || pos.qty <= 0) return;
  const book = state.books[ticker];
  const fresh = book !== undefined && isFresh(book.executedAtMs, now, profile.maxBookAgeMs);

  if (!pos.exit.latched) {
    if (!fresh) return; // stale or missing data is not a zero mark: no trigger either way
    const bCents = grossProceeds(book.yesBids, pos.qty);
    const bEntryCents = grossProceeds(pos.entryBook.yesBids, pos.qty);
    if (bCents >= bEntryCents) return;
    pos.exit.latched = true;
    pos.exit.latchedAtMs = now;
    ctx.note("STATE", "EXIT_TRIGGERED", { ticker, detail: { qty: pos.qty, bCents, bEntryCents } });
  }
  trySell(ctx, pos);
}

function trySell(ctx: EngineCtx, pos: Position): void {
  const { state, profile, now } = ctx;
  const ticker = pos.ticker;
  const block = (reason: Parameters<EngineCtx["note"]>[1], detail?: Record<string, string | number | null>) =>
    ctx.note("BLOCK", reason, detail ? { ticker, detail } : { ticker });

  if (!SELL_MODES.has(state.mode)) return block("MODE_BLOCKS_SELL", { mode: state.mode });

  const active = pos.exit.activeSellOrderId ? state.orders[pos.exit.activeSellOrderId] : undefined;
  if (active) {
    if (active.status === "UNKNOWN") return block("EXIT_BLOCKED_UNKNOWN", { orderId: active.orderId });
    return block("EXIT_SELL_PENDING", { orderId: active.orderId, status: active.status });
  }

  const last = pos.exit.lastSellTerminalAtMs;
  if (last !== null && now < last + profile.exitRetryMs) {
    return block("EXIT_RETRY_WAIT", { retryAtMs: last + profile.exitRetryMs });
  }

  const book = state.books[ticker];
  if (!book || !isFresh(book.executedAtMs, now, profile.maxBookAgeMs)) {
    return block("EXIT_BLOCKED_STALE", { bookAgeMs: book ? now - book.executedAtMs : null });
  }
  const limitCents = depthFloorCents(book.yesBids, profile.depthToleranceCents);
  if (limitCents === null) return block("EXIT_BLOCKED_NO_BID");

  // Never sell more than verified owned quantity minus anything still in flight.
  const sellable = pos.qty - inFlightSellQty(ctx, ticker);
  if (sellable <= 0) return block("EXIT_SELL_PENDING", { ownedQty: pos.qty });

  const n = state.nextId++;
  const intentId = `intent-${n}`;
  const orderId = `order-${n}`;
  state.orders[orderId] = {
    orderId,
    intentId,
    side: "SELL",
    ticker,
    gameId: pos.gameId,
    qty: sellable,
    limitCents,
    status: "SENDING",
    filledQty: 0,
    filledNotionalCents: 0,
    feesCents: 0,
    fillIds: [],
    createdAtMs: now,
    terminalAtMs: null,
    entryBook: null,
    reportedFilledQty: null,
  };
  pos.exit.activeSellOrderId = orderId;
  const command: Command = { kind: "SELL_IOC", intentId, orderId, ticker, qty: sellable, limitCents };
  ctx.emit(command);
  ctx.note("COMMAND", "SELL_SENT", {
    ticker,
    command,
    detail: { qty: sellable, limitCents, bestYesBidCents: bestYesBid(book.yesBids) },
  });
}

/** Contracts on sells that may still fill: open sells, and TERMINAL sells awaiting reported fills. */
function inFlightSellQty(ctx: EngineCtx, ticker: Ticker): number {
  return Object.values(ctx.state.orders)
    .filter((o) => o.side === "SELL" && o.ticker === ticker)
    .reduce((sum, o) => {
      if (o.status !== "TERMINAL") return sum + (o.qty - o.filledQty);
      return sum + Math.max(0, (o.reportedFilledQty ?? o.filledQty) - o.filledQty);
    }, 0);
}
