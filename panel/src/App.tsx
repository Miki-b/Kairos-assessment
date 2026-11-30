import { useEffect, useState, type ChangeEvent } from "react";
import type { Snapshot } from "../../src/status.js";
import { DayCard } from "./components/DayCard.js";
import { StatusBar } from "./components/StatusBar.js";
import { OrdersTable, PositionsTable } from "./components/Tables.js";
import { TraceTable } from "./components/TraceTable.js";

function asSnapshot(json: unknown): Snapshot {
  const s = json as Snapshot;
  if (!s || typeof s !== "object" || !s.day || !s.state || !Array.isArray(s.trace)) {
    throw new Error("not a Kairos snapshot.json (expected day, state and trace)");
  }
  return s;
}

export function App() {
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    fetch("./snapshot.json")
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`snapshot.json: HTTP ${r.status}`))))
      .then((json) => setSnapshot(asSnapshot(json)))
      .catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)));
  }, []);

  const onFile = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      setSnapshot(asSnapshot(JSON.parse(await file.text())));
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <main>
      <div className="topline">
        <h1>Kairos replay panel</h1>
        <span className="muted">Simulation only · read-only</span>
        <label className="file">
          Load snapshot… <input type="file" accept=".json,application/json" onChange={onFile} />
        </label>
      </div>
      {error && <p className="badge danger">{error}</p>}
      {!snapshot && !error && <p className="muted">Loading snapshot.json…</p>}
      {snapshot && (
        <>
          <StatusBar s={snapshot} />
          <div className="columns">
            <DayCard s={snapshot} />
            <div className="stack">
              <PositionsTable s={snapshot} />
              <OrdersTable s={snapshot} />
            </div>
          </div>
          <TraceTable trace={snapshot.trace} />
        </>
      )}
    </main>
  );
}
