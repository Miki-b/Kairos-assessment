import { describe, it } from "vitest";

// Not implemented yet. Cases copied from the brief (page 4).
describe("T2 fee-inclusive sizing and selling depth", () => {
  it.todo("D=500, free cash 500, fresh book YES 79x10 / NO 20x10: correct quantity, debit and original-book reference");
  it.todo("eligible ask with absent qualifying YES depth skips");
  it.todo("eligible ask with insufficient qualifying YES depth skips");
  it.todo("deposit, sale or fee reconciliation never increases frozen D or the per-buy allocation");
});
