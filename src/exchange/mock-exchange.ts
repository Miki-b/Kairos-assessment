// Scripted mock exchange. Tests script the responses for each order ID in advance; when the
// engine sends that order, the responses are queued and later delivered back to the engine as
// events through engine.submit(). Nothing is ever inferred: an order with no script gets no reply.

import type { Clock } from "../clock.js";
import type { HandleResult } from "../engine.js";
import type { Command, EngineEvent, OrderId, Side, Ticker } from "../types.js";
import type { ExchangeAdapter } from "./adapter.js";

export type ScriptStep =
  | { type: "ACCEPTED" } // acknowledgement only: never a fill
  | { type: "FILL"; qty: number; priceCents: number; feeCents?: number; fillId?: string } // fee defaults to 1/contract
  | { type: "TERMINAL"; filledQty: number } // order finished; exchange's cumulative fill count
  | { type: "UNKNOWN" }; // status cannot be determined

interface EngineLike {
  submit(event: EngineEvent): Promise<HandleResult>;
}

export class MockExchange implements ExchangeAdapter {
  readonly sent: Command[] = [];
  private readonly scripts = new Map<OrderId, ScriptStep[]>();
  private readonly tickerScripts = new Map<Ticker, ScriptStep[][]>();
  private readonly outbox: EngineEvent[] = [];
  private n = 0;

  constructor(private readonly clock: Clock) {}

  /** Script the responses for an order that the engine will send later. */
  script(orderId: OrderId, steps: ScriptStep[]): void {
    this.scripts.set(orderId, steps);
  }

  /** Script the responses for the next order sent on a ticker (queued; used in send order). */
  scriptNextOnTicker(ticker: Ticker, steps: ScriptStep[]): void {
    const queue = this.tickerScripts.get(ticker) ?? [];
    queue.push(steps);
    this.tickerScripts.set(ticker, queue);
  }

  async send(command: Command): Promise<void> {
    this.sent.push(command);
    if (command.kind === "CANCEL") return;
    const steps = this.scripts.get(command.orderId) ?? this.tickerScripts.get(command.ticker)?.shift() ?? [];
    this.scripts.delete(command.orderId);
    this.respond(command.orderId, command.kind === "BUY_IOC" ? "BUY" : "SELL", steps);
  }

  /** Queue responses for an order directly (e.g. reconciliation of an order sent before a restart). */
  respond(orderId: OrderId, side: Side, steps: ScriptStep[]): void {
    for (const step of steps) this.outbox.push(this.toEvent(orderId, side, step));
  }

  get pending(): number {
    return this.outbox.length;
  }

  /** Deliver queued responses one at a time, in order, through engine.submit(). */
  async deliverAll(engine: EngineLike): Promise<HandleResult[]> {
    const results: HandleResult[] = [];
    while (this.outbox.length > 0) results.push(await engine.submit(this.outbox.shift()!));
    return results;
  }

  private toEvent(orderId: OrderId, side: Side, step: ScriptStep): EngineEvent {
    const now = this.clock.now();
    const k = ++this.n;
    switch (step.type) {
      case "FILL":
        return {
          kind: "FILL",
          fillId: step.fillId ?? `${orderId}:fill:${k}`,
          orderId,
          side,
          qty: step.qty,
          priceCents: step.priceCents,
          feeCents: step.feeCents ?? step.qty, // mock fee: 1 cent per contract
          executedAtMs: now,
          receivedAtMs: now,
        };
      case "TERMINAL":
        return { kind: "ORDER_OUTCOME", id: `${orderId}:terminal:${k}`, orderId, status: "TERMINAL", filledQty: step.filledQty, receivedAtMs: now };
      case "ACCEPTED":
      case "UNKNOWN":
        return { kind: "ORDER_OUTCOME", id: `${orderId}:${step.type.toLowerCase()}:${k}`, orderId, status: step.type, receivedAtMs: now };
    }
  }
}
