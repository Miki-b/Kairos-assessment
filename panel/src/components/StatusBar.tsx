import type { Snapshot } from "../../../src/status.js";
import { formatTime } from "../format.js";

const ACTIONS = ["START", "PAUSE", "RESUME", "STOP"] as const;
const READ_ONLY_TIP = "read-only view of a replay; actions go through the engine API";

export function StatusBar({ s }: { s: Snapshot }) {
  return (
    <header className="status">
      <div className="status-row">
        <span className={`badge mode-${s.mode}`}>mode: {s.mode}</span>
        {s.riskHalted && <span className="badge danger">RISK HALTED</span>}
        {s.needsResume && <span className="badge warn">NEEDS RESUME</span>}
        <span className="muted">
          day {s.day.localDay} · last event {formatTime(s.atMs)} UTC · fixture {s.fixture}
        </span>
        <span className="controls">
          {ACTIONS.map((a) => (
            <button key={a} disabled title={READ_ONLY_TIP}>
              {a}
            </button>
          ))}
        </span>
      </div>
      <div className="status-row">
        <strong>New entries:</strong>
        {s.entryBlockers.length === 0 ? (
          <span className="badge ok">allowed</span>
        ) : (
          s.entryBlockers.map((b) => (
            <span key={b} className="badge warn">
              {b}
            </span>
          ))
        )}
      </div>
    </header>
  );
}
