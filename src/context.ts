// What the engine hands to its helper modules for one event: state, config, the current time,
// and functions to write a trace line or emit a command.

import type { Profile } from "./config.js";
import type { Command, EngineState, Ms, ReasonCode, TraceEntry, TraceKind } from "./types.js";

export type TraceExtra = Omit<TraceEntry, "n" | "atMs" | "kind" | "reason">;

export interface EngineCtx {
  state: EngineState;
  profile: Profile;
  now: Ms;
  note: (kind: TraceKind, reason: ReasonCode, extra?: TraceExtra) => void;
  emit: (command: Command) => void;
}
