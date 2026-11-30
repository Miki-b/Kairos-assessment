import { describe, it } from "vitest";

// Not implemented yet. Cases copied from the brief (page 4).
describe("T6 modes and loss halt", () => {
  it.todo("Pause from each of the five modes, and repeated EXIT_ONLY pauses");
  it.todo("OFF and DEMO emit no production writes");
  it.todo("STOPPING emits only existing-order cancellation");
  it.todo("E0=500, F=0, C=400, L=75: loss equals threshold and halts");
  it.todo("L=76: below threshold, no halt");
  it.todo("halt blocks new buys, keeps latched exits where permitted, does not close all positions");
  it.todo("halt survives save/load");
  it.todo("a 100 external allocation plus matching cash increase does not hide the loss");
});
