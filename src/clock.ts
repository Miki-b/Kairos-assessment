// Injected clock. The engine never reads Date.now() directly, so tests and replays control time.

import type { Ms } from "./types.js";

export interface Clock {
  now(): Ms;
}

/** Manually controlled clock for tests and replays. Time only moves when you move it. */
export class TestClock implements Clock {
  private current: Ms;

  constructor(startMs: Ms = 0) {
    this.current = startMs;
  }

  now(): Ms {
    return this.current;
  }

  set(ms: Ms): void {
    this.current = ms;
  }

  advance(ms: Ms): void {
    if (ms < 0) throw new Error("TestClock cannot go backwards via advance()");
    this.current += ms;
  }
}
