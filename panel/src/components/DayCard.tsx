import type { Snapshot } from "../../../src/status.js";
import { formatCents } from "../format.js";

function Bar({ value, max, danger }: { value: number; max: number; danger?: boolean }) {
  const pct = max > 0 ? Math.min(100, (value / max) * 100) : 0;
  return (
    <div className="bar" title={`${value} / ${max}`}>
      <div className={`bar-fill${danger ? " danger" : ""}`} style={{ width: `${pct}%` }} />
    </div>
  );
}

export function DayCard({ s }: { s: Snapshot }) {
  const d = s.day;
  const used = d.filledBuys + d.pendingEntrySlots;
  return (
    <section className="card">
      <h2>
        Day {d.localDay} <span className="muted">({d.timezone})</span>
      </h2>
      <dl className="grid">
        <dt>D (opening cash)</dt>
        <dd>{formatCents(d.D)}</dd>
        <dt>E0 (opening equity)</dt>
        <dd>
          {formatCents(d.E0)} {!d.baselineVerified && <span className="badge warn">no valid baseline</span>}
        </dd>
        <dt>1% per-buy limit</dt>
        <dd>{formatCents(d.limits.maxBuyDebitCents)}</dd>
        <dt>Cash</dt>
        <dd>{formatCents(d.cashCents)}</dd>
        <dt>Open reservations</dt>
        <dd>{formatCents(d.reservedCents)}</dd>
        <dt>Free cash</dt>
        <dd>{formatCents(d.freeCashCents)}</dd>
        <dt>External flows F</dt>
        <dd>{formatCents(d.externalFlowsCents)}</dd>
        <dt>Liquidation value L</dt>
        <dd>
          {formatCents(d.liquidationValueCents)} {d.dataHalt && <span className="badge danger">DATA_HALT</span>}
        </dd>
        <dt>Position slots</dt>
        <dd>
          {d.activeContracts} / {d.maxContractSlots}
        </dd>
        <dt>Exposure (at cost)</dt>
        <dd>
          {formatCents(d.exposureCents)} / {formatCents(d.limits.totalExposureCapCents)}
        </dd>
      </dl>
      <div className="meter">
        <span>
          Loss {d.lossCents === null ? "not verifiable (no baseline / DATA_HALT)" : formatCents(d.lossCents)} of halt threshold{" "}
          {formatCents(d.limits.lossHaltCents)}
        </span>
        <Bar value={d.lossCents ?? 0} max={d.limits.lossHaltCents} danger={s.riskHalted} />
      </div>
      <div className="meter">
        <span>
          Buys used {d.filledBuys} of {d.maxFilledBuys}
          {d.pendingEntrySlots > 0 && ` (+${d.pendingEntrySlots} pending = ${used})`}
        </span>
        <Bar value={used} max={d.maxFilledBuys} />
      </div>
      <div className="meter">
        <span>
          Gross buy spend {formatCents(d.grossBuySpendCents)} of D {formatCents(d.D)}
        </span>
        <Bar value={d.grossBuySpendCents} max={d.D} />
      </div>
    </section>
  );
}
