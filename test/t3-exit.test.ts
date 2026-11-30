import { describe, it } from "vitest";

// Not implemented yet. Cases copied from the brief (page 4).
describe("T3 fixed, latched exits", () => {
  it.todo("B equal to B_entry (79) does not exit");
  it.todo("sufficient fresh 78 bid triggers the exit");
  it.todo("after a partial sale, an 85 rebound keeps the remaining position latched");
  it.todo("after terminal reconciliation and 2 seconds, the next sell is priced from the fresh bid");
  it.todo("75 best bid");
  it.todo("no bids blocks the sell");
  it.todo("stale book does not trigger or price a sell");
  it.todo("never sells more than verified owned quantity");
  it.todo("entry reference survives save/load");
});
