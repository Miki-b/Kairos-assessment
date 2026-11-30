// Exchange adapter boundary. The engine hands it commands only after the matching reservation
// and order record exist. Replies (acks, fills, outcomes) come back later as engine events.

import type { Command } from "../types.js";

export interface ExchangeAdapter {
  send(command: Command): Promise<void>;
}

/** Adapter that accepts and records commands without replying. */
export class RecordingAdapter implements ExchangeAdapter {
  readonly sent: Command[] = [];

  async send(command: Command): Promise<void> {
    this.sent.push(command);
  }
}
