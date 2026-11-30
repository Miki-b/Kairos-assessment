import { describe, it } from "vitest";

// Not implemented yet. Cases copied from the brief (page 4).
describe("T4 quota, exposure and concurrent requests", () => {
  it.todo("with 99 filled buys, two concurrent different-contract crossings: at most one reserves/dispatches");
  it.todo("partial first fill converts the reserved slot to the 100th count; later fills add no count");
  it.todo("confirmed whole-order zero fill releases the unused slot");
  it.todo("at 100 buys a protective exit still works");
  it.todo("total exposure cap at equality and one cent above, including pending reservations");
  it.todo("per-game cap at equality and one cent above, with two tickers for the same game");
});
