// Durable state as JSON. Saves are atomic (write a temp file, then rename over the target), so a
// crash mid-save leaves either the old file or the new one, never half of each.

import { readFile, rename, writeFile } from "node:fs/promises";
import type { EngineState } from "./types.js";

export async function saveState(state: EngineState, path: string): Promise<void> {
  const tmp = `${path}.${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify(state, null, 2), "utf8");
  await rename(tmp, path);
}

/**
 * Load saved state for recovery. Unresolved orders and reservations are kept as saved and
 * nothing is resent. An order still SENDING was written ahead but we never heard back, so it may
 * or may not have reached the exchange: it becomes UNKNOWN (reservation and slot kept, sells
 * blocked) until a TERMINAL outcome reconciles it. needsResume is set, so no new entries happen
 * until an explicit RESUME.
 */
export async function loadState(path: string): Promise<EngineState> {
  const parsed: unknown = JSON.parse(await readFile(path, "utf8"));
  assertState(parsed);
  for (const order of Object.values(parsed.orders)) {
    if (order.status === "SENDING") order.status = "UNKNOWN";
  }
  return { ...parsed, needsResume: true };
}

const REQUIRED_KEYS = [
  "mode",
  "riskHalted",
  "needsResume",
  "day",
  "reservations",
  "orders",
  "positions",
  "signals",
  "books",
  "lastSeq",
  "seenEventIds",
  "seenFillIds",
  "nextId",
  "trace",
  "pastDays",
  "timezone",
  "lastPositionChangeAtMs",
  "riskHaltedDay",
] as const;

function assertState(value: unknown): asserts value is EngineState {
  if (typeof value !== "object" || value === null) throw new Error("state file: not an object");
  const obj = value as Record<string, unknown>;
  if (obj.schemaVersion !== 1) throw new Error(`state file: unsupported schemaVersion ${String(obj.schemaVersion)}`);
  const missing = REQUIRED_KEYS.filter((k) => !(k in obj));
  if (missing.length > 0) throw new Error(`state file: missing ${missing.join(", ")}`);
}
