import { describe, it } from "vitest";

// Not implemented yet. Cases copied from the brief (page 4).
describe("T5 unknown outcomes and restart", () => {
  it.todo("UNKNOWN submission survives save + reconstruct with cash/quota/exposure obligations");
  it.todo("no resend and no re-entry in that contract after restart");
  it.todo("partial fill + terminal remainder reconciles; replayed fill changes nothing");
  it.todo("owned quantity, count and reservation release happen exactly once");
  it.todo("recovery does not silently resume new entries");
  it.todo("UNKNOWN exit blocks duplicate sells");
});
