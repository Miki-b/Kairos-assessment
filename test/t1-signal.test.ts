import { describe, it } from "vitest";

// Not implemented yet. Cases copied from the brief (page 4).
describe("T1 signal lifecycle and consumed skips", () => {
  it.todo("79 -> 80 produces one buy when guards pass");
  it.todo("already-high startup quote produces no buy");
  it.todo("expired arm produces no buy");
  it.todo("duplicate events produce no buy");
  it.todo("stale events produce no buy");
  it.todo("81 ask at crossing skips; changing the ask to 80 does not revive it");
  it.todo("after cooldown, a new <=79 low and crossing can qualify");
  it.todo("a crossing exactly at arm expiry is valid");
});
