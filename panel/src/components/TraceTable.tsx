import { useMemo, useState } from "react";
import type { TraceEntry, TraceKind } from "../../../src/types.js";
import { NO_FILTER, filterTrace, type TraceFilter } from "../filter.js";
import { formatDetail, formatTime } from "../format.js";

const KINDS: TraceKind[] = ["COMMAND", "SKIP", "BLOCK", "IGNORE", "SIGNAL", "STATE"];

export function TraceTable({ trace }: { trace: TraceEntry[] }) {
  const [filter, setFilter] = useState<TraceFilter>(NO_FILTER);
  const tickers = useMemo(() => [...new Set(trace.flatMap((t) => (t.ticker ? [t.ticker] : [])))].sort(), [trace]);
  const rows = useMemo(() => filterTrace(trace, filter), [trace, filter]);

  return (
    <section className="card">
      <h2>
        Trace <span className="muted">({rows.length} of {trace.length})</span>
      </h2>
      <div className="filters">
        <select value={filter.kind} onChange={(e) => setFilter({ ...filter, kind: e.target.value as TraceFilter["kind"] })}>
          <option value="ALL">all categories</option>
          {KINDS.map((k) => (
            <option key={k} value={k}>
              {k}
            </option>
          ))}
        </select>
        <select value={filter.ticker} onChange={(e) => setFilter({ ...filter, ticker: e.target.value })}>
          <option value="ALL">all tickers</option>
          {tickers.map((t) => (
            <option key={t} value={t}>
              {t}
            </option>
          ))}
        </select>
        <input placeholder="search reason, id, values…" value={filter.text} onChange={(e) => setFilter({ ...filter, text: e.target.value })} />
      </div>
      <table className="trace">
        <thead>
          <tr>
            <th>#</th>
            <th>Time (UTC)</th>
            <th>Category</th>
            <th>Reason</th>
            <th>Ticker</th>
            <th>Values</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((t) => (
            <tr key={t.n} className={`kind-${t.kind}`}>
              <td className="num">{t.n}</td>
              <td className="nowrap">{formatTime(t.atMs)}</td>
              <td>{t.kind}</td>
              <td className="nowrap">{t.reason}</td>
              <td>{t.ticker ?? ""}</td>
              <td className="values">{t.command ? `${t.command.kind} ${t.command.orderId} · ` : ""}{formatDetail(t.detail)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}
