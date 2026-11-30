import type { Snapshot } from "../../../src/status.js";
import { formatCents } from "../format.js";

export function PositionsTable({ s }: { s: Snapshot }) {
  const rows = Object.entries(s.tickers).filter(([, t]) => t.position !== null);
  return (
    <section className="card">
      <h2>Positions</h2>
      {rows.length === 0 ? (
        <p className="muted">No positions.</p>
      ) : (
        <table>
          <thead>
            <tr>
              <th>Ticker</th>
              <th className="num">Held qty</th>
              <th className="num">Cost + fees</th>
              <th className="num" title="Stop reference: proceeds of selling the held qty into the entry book">
                B_entry(q)
              </th>
              <th className="num" title="Proceeds of selling the held qty into the current book (fresh books only)">
                B(q) now
              </th>
              <th>Exit</th>
              <th>Active sell</th>
              <th className="num">Realized P&amp;L</th>
            </tr>
          </thead>
          <tbody>
            {rows.map(([ticker, t]) => {
              const p = t.position!;
              return (
                <tr key={ticker} className={p.qty === 0 ? "muted" : ""}>
                  <td>{ticker}</td>
                  <td className="num">{p.qty}</td>
                  <td className="num">{formatCents(p.costCents + p.entryFeesCents)}</td>
                  <td className="num">{formatCents(p.bEntryCents)}</td>
                  <td className="num">{p.qty > 0 ? (p.bNowCents === null ? "no fresh book" : formatCents(p.bNowCents)) : "—"}</td>
                  <td>{p.exit.latched ? <span className="badge danger">LATCHED</span> : p.qty === 0 ? "closed" : "armed stop"}</td>
                  <td>{p.exit.activeSellOrderId ?? "—"}</td>
                  <td className={`num ${p.realizedPnlCents < 0 ? "neg" : ""}`}>{formatCents(p.realizedPnlCents)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
    </section>
  );
}

export function OrdersTable({ s }: { s: Snapshot }) {
  const orders = Object.values(s.state.orders);
  return (
    <section className="card">
      <h2>Orders</h2>
      <table>
        <thead>
          <tr>
            <th>Order</th>
            <th>Side</th>
            <th>Ticker</th>
            <th className="num">Qty</th>
            <th className="num">Limit</th>
            <th>Status</th>
            <th className="num">Filled</th>
            <th className="num">Reservation left</th>
          </tr>
        </thead>
        <tbody>
          {orders.map((o) => {
            const res = s.state.reservations[o.orderId];
            return (
              <tr key={o.orderId} className={o.status === "UNKNOWN" ? "row-unknown" : ""}>
                <td>{o.orderId}</td>
                <td>{o.side}</td>
                <td>{o.ticker}</td>
                <td className="num">{o.qty}</td>
                <td className="num">{formatCents(o.limitCents)}</td>
                <td>
                  {o.status}
                  {o.cancelRequestedAtMs !== null && " (cancel sent)"}
                </td>
                <td className="num">{o.filledQty}</td>
                <td className="num">{res ? formatCents(res.remainingCents) : "—"}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </section>
  );
}
