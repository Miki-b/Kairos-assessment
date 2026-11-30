# Kairos – safe trading simulation (candidate assessment)

A local, event-driven strategy engine with a scripted mock exchange, deterministic fixtures, a replay
runner and a small read-only React/Vite status panel. **Simulation only:** no exchange connection,
credentials, real or demo trading. "LIVE" is just a simulated mode name.

> Status: work in progress. Implemented: event intake, entry signal, sizing, atomic admission, the
> daily quota, exposure caps, fills and order outcomes (including UNKNOWN), write-ahead JSON
> persistence, fixed latched exits, modes with START/PAUSE/STOP/RESUME, the loss halt and UTC day
> rollover, the replay runner with fixtures, and a read-only React/Vite panel.

## Commands

| What | Command |
| --- | --- |
| Install | `npm ci` |
| Type check | `npm run typecheck` |
| Tests | `npm test` |
| Replay (exports to `out/`) | `npm run replay -- fixtures/demo-day.json` (or `fixtures/loss-halt.json`; an optional second argument sets the output folder, e.g. `npm run replay -- fixtures/loss-halt.json out/loss-halt`) |
| Panel (first time) | `npm ci --prefix panel` |
| Panel data | `npm run panel:data` (copies `out/snapshot.json`; or pass a path, e.g. `npm run panel:data -- docs/sample-run-loss-halt/snapshot.json`) |
| Panel (dev server) | `npm run panel`, then open the printed URL (http://localhost:5173) |
| Panel build | `npm run panel:build` (runs the panel typecheck, then `vite build` into `panel/dist/`) |
| Time report | `npm run time` |

## Runtime

- Node.js 20 or later (developed on Node 22.17.0), npm, ESM.
- TypeScript 7 in strict mode, Vitest 5 for tests, tsx to run TypeScript scripts.

## Layout

```
src/            engine code (no React; the only I/O is persistence/replay)
src/exchange/   scripted mock exchange adapter
fixtures/       deterministic JSON event streams
test/           tests: book/config helpers, plus one file per public group t1..t6
panel/          React + Vite read-only panel (separate package.json)
docs/           design notes, sample runs
out/            replay exports (gitignored)
```

## Assumptions

- Money is integer cents and time is epoch ms (UTC). Percent limits are computed as
  `floor(amount * bps / 10000)`. Flooring never loosens a limit, and with the page-2 values
  every result is exact (500 / 2500 / 10000 / 1000 cents).
- Event shapes follow the brief's suggested contract, plus a `kind` discriminator on every event.
  `OrderOutcome` adds an `ACCEPTED` status (an acknowledgement, never a fill) and a cumulative
  `filledQty` for reconciliation. `EXTERNAL_FLOW` (F) and `VALUATION` (L) events feed the loss formula.
- Sequence numbers are checked per stream, where a stream is `TRADE:<ticker>` or `BOOK:<ticker>`.
- Freshness: an event is fresh if `executedAtMs <= now` and `now - executedAtMs <= 2000`. Age is
  measured from execution time, so an old snapshot that arrives late is still stale.
- Intake checks: a duplicate event ID is ignored for every event type. Sequence, future-timestamp
  and staleness checks apply to **market data only** (trades and books). A late fill or order
  outcome is still a fact about our own order, so it is never dropped as stale.
- **Remaining gross daily buy spending = D − grossBuySpend − open buy reservations.** The brief
  names this limit but page 2 gives no value, so we cap gross buy spending at D per day.
- Signal: the first accepted trade for a ticker never counts as a crossing (it has no previous
  price). A crossing exactly at the arm expiry is valid. An expired arm does not start a cooldown,
  but a skip does. After the cooldown ends, a new ≤79¢ trade is needed: a low that arrived
  *during* the cooldown does not count.
- Entry guards run in a fixed order, and the first one that fails is the skip reason. The order
  is: mode allows entries (`MODE_NOT_LIVE`) → not risk-halted → no pending resume →
  day baseline verified (`NO_DAY_BASELINE`) → one intent/position per contract → quota
  (`QUOTA_FULL`) → fresh book → an ask exists (`NO_ASK`) → best ask ≤ 80¢ → planned qty ≥ 1 →
  qualifying YES depth ≥ planned qty.
- Sizing uses the worst case of 81¢ per contract (80¢ cap + 1¢ fee) for every limit. The limits
  are: 1% of D, free cash, remaining daily spend, total and per-game exposure, 20 slots, and the
  YES ask quantity at ≤80¢. The trace reports the limit that set the quantity.
- New state starts in mode `OFF`; tests and replays set the mode explicitly.
- Modes, where the brief is silent (the safer choice was taken each time):
  - **Exits in every mode.** The exit stop is evaluated and may latch in every mode. A latch is
    state, not a write, and it means a position past its stop is sold as soon as selling is
    allowed again.
  - **STOP from OFF or DEMO is rejected.** STOPPING sends cancels, a write those modes must not gain.
  - **START while halted goes to EXIT_ONLY, not LIVE.** RESUME while halted leaves EXIT_ONLY as it is.
  - **EXIT_ONLY cancels open buys once.** The brief's "cancels/reconciles pending buys" is
    implemented as one CANCEL per open buy when EXIT_ONLY is entered; the reservation is held until
    TERMINAL.
  - **DEMO has no ledger of its own.** It only guarantees no production writes; a separate demo
    ledger is not implemented.
- Loss halt:
  - **A missing valuation L counts as 0**, which is the most conservative value. The last supplied L
    is used until the next `VALUATION` event; it is not re-marked when fills change the position
    (see Known limitations).
  - **Only the brief's mode change.** The brief says "LIVE becomes EXIT-ONLY; OFF/DEMO/STOPPING do
    not gain write permissions", so the halt changes only LIVE.
  - **Nothing clears the halt within a UTC day.** The brief only lists what cannot clear it
    (restart, price recovery, deposit), so no operator action clears it either.
- **Admission boundary:** `engine.submit(event)` is the safe entry point. It runs events one at a
  time through an in-process serial queue (`src/serial-queue.ts`). Inside one event, the guards,
  sizing, reservation and order record are all synchronous (`handle()`), and only then are the
  commands sent to the exchange adapter, which may await. `handle()` remains for synchronous tests.
  If the adapter throws, the order stays `SENT` and keeps its reservation until an outcome
  reconciles it.
- **Quota:** `filledBuysToday + pendingEntrySlots + 1 <= 100`, where a pending slot is a buy
  reservation that has had neither a positive fill nor a confirmed zero fill yet. The check runs
  right after the one-per-contract guard, before the book and sizing.
- **Exposure** = remaining entry cost + entry fees of held positions + the remaining (maximum) debit
  of unresolved buy reservations. It is measured at cost, never at market value. The per-game cap
  adds up every ticker with the same `gameId`.
- **Buy fills.** A fill is rejected, with a trace reason, if:
  - its `fillId` was already applied (`DUPLICATE_FILL`)
  - the order is unknown (`FILL_UNKNOWN_ORDER`)
  - the side is wrong (`FILL_WRONG_SIDE`)
  - it would exceed the order quantity (`OVERFILL`)
  - its qty, price or fee is invalid (`FILL_INVALID`)

  Each applied fill debits cash and adds to gross spend by `qty × price + fee`, and reduces the
  reservation by the same amount, so cash is never debited twice. The first positive fill counts
  the buy once and frees its pending slot. B_entry is recomputed from the stored entry book for the
  total filled quantity. Fills are applied even while `needsResume` is set (they are facts, not new
  entries).
- **Order outcomes.** `ACCEPTED` is only an acknowledgement and never upgrades `UNKNOWN`.
  `UNKNOWN` keeps the full reservation and slot, and the order is never resent. `TERMINAL` must
  carry `filledQty`. The unused reservation is released once, and then the reservation is deleted.
  - **TERMINAL reports more fills than were received:** 81¢ (the worst case) per missing contract
    stays reserved (`AWAITING_FILLS`) until those fills arrive, and only the rest is released. For a
    sell, the sell stays active, so nothing is sold again until the reported fills arrive.
  - **TERMINAL reports fewer fills than were applied:** the applied fills are kept, because they are
    facts, and `TERMINAL_FILL_MISMATCH` is traced so the operator sees the disagreement.
  A whole-order zero fill also frees the slot and starts the 60 s cooldown. Outcomes that arrive
  after `TERMINAL` are ignored.
- **Persistence (write-ahead).** The engine does no file I/O. `submit()` calls an optional
  `beforeSend(state)` hook after the order record and reservation exist and before any command
  reaches the adapter. Tests and replay pass a hook that calls `saveState`, so an order can never be
  sent without being on disk first. If the hook fails, nothing is sent. `saveState` writes to a temp
  file and renames it over the target, so a save is atomic.
- **Recovery.** `loadState` checks `schemaVersion` and the required keys, and keeps unresolved orders
  and reservations as they are. An order still `SENDING` (written ahead but never heard from) may or
  may not have reached the exchange, so it becomes `UNKNOWN`: its reservation and slot are kept and
  it is never resent. Loading sets `needsResume`, and only an operator `RESUME` clears it. `RESUME`
  never clears a risk halt. A fill moves `SENDING` to `ACCEPTED`, because the exchange evidently has
  the order.
- **Exits.** The stop is checked on every accepted book or trade for a held contract, and after every
  sell fill or outcome. B(q) is the gross proceeds of selling the owned q into the current fresh
  book, and B_entry(q) is the same q sold into the stored entry book. They are compared as totals
  for the same q, which equals comparing per-contract averages.
  - **Trigger:** B(q) < B_entry(q) latches the exit. Equality does not. A stale or missing book never
    triggers, and an empty fresh book counts as 0 and does trigger.
  - **Selling once latched:** the position is sold until flat. Each sell is one IOC at
    max(1¢, best YES bid − 2¢) for the owned qty minus anything still in flight, and only one sell is
    active at a time.
  - **Blocked or delayed sells:** no bids → `EXIT_BLOCKED_NO_BID`; stale book →
    `EXIT_BLOCKED_STALE`; UNKNOWN sell → `EXIT_BLOCKED_UNKNOWN` until a TERMINAL reconciles it; less
    than 2 s after the last sell went TERMINAL → `EXIT_RETRY_WAIT`.
  - **What does not stop an exit:** the buy quota, slots and `needsResume`.
  - **Modes:** sells are allowed only in LIVE and EXIT_ONLY, so OFF/DEMO/STOPPING latch but do not
    sell (more in step 7).
- **Sell accounting.** Cash goes up by `qty × price − fee`. Entry cost and entry fees are removed at
  the floored average per contract, and any remainder is removed when the position reaches 0.
  Realized P&L = proceeds − sell fee − entry cost and fees removed. Sales never change gross buy
  spend, the buy count or D. When the position is flat, the latch clears and a 60 s cooldown starts,
  so re-entry needs a new low and a new crossing.

## Modes

The policy is data in `src/modes.ts` (`MODE_RULES`, `TRANSITIONS`):

| Mode | New entries | Exit stop evaluated / latched | Sells sent | Cancels sent | Fills/outcomes applied |
| --- | --- | --- | --- | --- | --- |
| LIVE | yes | yes | yes | yes | yes |
| EXIT_ONLY | no | yes | yes | yes (pending buys, on entry) | yes |
| OFF | no | yes (state only) | no | no | yes |
| DEMO | no | yes (state only) | no | no | yes |
| STOPPING | no | yes (state only) | no | yes (all open orders, on entry) | yes |

| Action | LIVE | EXIT_ONLY | OFF | DEMO | STOPPING |
| --- | --- | --- | --- | --- | --- |
| PAUSE | → EXIT_ONLY | unchanged | unchanged | unchanged | unchanged |
| START | rejected | rejected | → LIVE (→ EXIT_ONLY if halted) | rejected | rejected |
| STOP | → STOPPING | → STOPPING | rejected | rejected | unchanged |
| RESUME | unchanged | → LIVE (stays EXIT_ONLY if halted) | unchanged | unchanged | unchanged |

RESUME always clears `needsResume`. STOPPING becomes OFF automatically (actor `engine`) once no
order is still open. Every transition is traced with `from`, `to`, `actor` and `cause`. Rejected
actions are traced as `MODE_TRANSITION_REJECTED` and never throw. CANCEL commands are sent at
most once per order, and the reservation is kept until a TERMINAL outcome arrives.

**Loss halt.** loss = max(0, E0 + F − C − L), recomputed after every fill, external flow and
valuation. When loss ≥ 5% of E0 (2,500¢; equality halts), `riskHalted` is set and `LOSS_HALT` is
traced with every term. Only LIVE changes mode (to EXIT_ONLY, which cancels pending buys).
OFF/DEMO/STOPPING keep their mode, so they gain no write permission. Positions are not sold because
of the halt; already-latched exits keep selling where the mode allows it. The halt is saved to disk,
and RESUME, START, recovery, a deposit or a valuation that bounces back cannot clear it.

## Replay

```
npm run replay -- fixtures/demo-day.json [out-dir]
```

The output folder defaults to `out/`. `--out <dir>` also works in bash/cmd, but PowerShell strips
the `--` that npm needs, so prefer the plain second argument.

The runner (`src/replay.ts`, `src/replay/`) drives the real engine the way production would:
- every event goes through `engine.submit()`;
- a write-ahead `beforeSend` saves the state file before each order is sent;
- the scripted mock exchange's answers are delivered back through `submit()` after each step.

The engine clock is set from each step's `at` (receive time), never the wall clock, so the same
fixture always gives byte-identical output (tested).

Output files:

| File | Contents |
| --- | --- |
| `out/snapshot.json` | What the panel reads: mode, `riskHalted`, `needsResume`, current entry blockers, a day summary (D, E0, limits, cash, reservations, free cash, F, L, loss, buys out of 100, gross spend, exposure), closed days, per-ticker summaries (position, B_entry and the current B for the owned qty, latch/exit state, P&L, signal, open orders), the full state, and the full trace |
| `out/trace.jsonl` | One audit record per line: `n`, `at`, `decision` (COMMAND/SKIP/BLOCK/IGNORE/SIGNAL/STATE), `reason`, `eventId`, `ticker`, `command`, `values` |
| `out/state.json` | The durable state file, written ahead of every send and at the end |

**Fixture format** (`fixtures/*.json`). Every step has `at` (an ISO time or epoch ms; the clock is
set to it) and an optional `note`. Event IDs, sequence numbers and fill IDs are generated when
omitted, so fixtures can be typed by hand.

```json
{ "name": "...", "config": { "dayUtc": "2026-11-30", "openingCashDCents": 50000,
  "openingEquityE0Cents": 50000, "cashCents": 50000, "mode": "OFF" },
  "steps": [ { "at": "2026-11-30T14:00:01.000Z", "type": "TRADE", ... }, ... ] }
```

| `type` | Fields |
| --- | --- |
| `TRADE` | `ticker`, `gameId`, `priceCents`, optional `executedAt`, `id`, `seq` |
| `BOOK` | `ticker`, `yesBids`, `noBids` (`[[priceCents, qty], ...]`), optional `executedAt`, `id`, `seq` |
| `FILL` | `orderId`, `side`, `qty`, `priceCents`, optional `feeCents` (default 1/contract), `fillId`, `executedAt` |
| `TERMINAL` | `orderId`, `filledQty` |
| `UNKNOWN`, `ACCEPTED` | `orderId` |
| `EXTERNAL_FLOW` | `amountCents` |
| `VALUATION` | `liquidationValueCents` |
| `START`, `PAUSE`, `RESUME`, `STOP` | optional `actor` |
| `SCRIPT` | `ticker`, `respond`: how the mock answers the next order on that ticker, e.g. `[{"type":"FILL","qty":4,"priceCents":80},{"type":"TERMINAL","filledQty":4}]` |
| `RESTART` | Saves the state, discards the engine, loads from the file (`needsResume` set, nothing resent) and traces `RECOVERED` |

Order IDs are deterministic (`order-1`, `order-2`, ... in send order), so later steps can refer
to them.

Fixtures:
- **`demo-day.json`** tells one day in order: a low arms, a crossing buys 6 and 4 fill, a
  valuation, a book drop latches the exit (sell at bid − 2, partial), a rebound inside the 2 s wait,
  then the retry and flat → cooldown. Next come a skipped signal (`ASK_ABOVE_CAP`), an UNKNOWN buy,
  Pause (with a cancel), a restart, reconciliation plus a duplicate fill, Resume, and a midnight
  rollover that blocks entries until the day-2 baseline valuation.
- **`loss-halt.json`** uses the T6 numbers and ends halted.

## Panel

`panel/` is a separate React + Vite + TypeScript package, read-only and with no UI library. It loads
`panel/public/snapshot.json`; a demo-day copy is committed, so `npm run panel` works right after
install. Use **Load snapshot…** to open any other snapshot (for example
`docs/sample-run-loss-halt/snapshot.json`) without rebuilding. The snapshot types come from
`src/status.ts` and `src/types.ts` through type-only imports, so they are not duplicated and no
engine code is bundled.

What it shows:
- **Status bar:** mode, risk halt, needs-resume, UTC day, last event time, and the current
  entry-block reasons.
- **Day card:** D, E0 (marked provisional until the day baseline is set), the 1% limit, cash, open
  reservations, free cash, F, L, exposure, loss against the halt threshold, buys used out of 100
  (plus pending), and gross spend against D.
- **Positions:** held qty, cost, the B_entry(q) stop reference, B(q) now (fresh books only), the exit
  latch, the active sell and realized P&L.
- **Orders:** status (UNKNOWN highlighted, cancels noted), filled qty and the reservation left.
- **Trace:** filters by category, ticker and text. Commands, skips and blocks are coloured
  differently.

The START/PAUSE/RESUME/STOP buttons are shown disabled. This is a read-only view of a replay, and
the brief requires no control buttons. All money is shown in dollars, as formatting only; the
values stay in integer cents.

## Sample runs

Committed outputs, so nothing needs to be run to review them:
- `docs/sample-run/`: `snapshot.json` and `trace.jsonl` from `fixtures/demo-day.json`.
- `docs/sample-run-loss-halt/`: the same from `fixtures/loss-halt.json`.

## Day rollover

`src/day.ts`. The day is the UTC date of **event time**, not the wall clock:
- trades, books and fills use `executedAtMs`;
- order outcomes use `receivedAtMs`;
- operator actions, flows and valuations use `atMs`.

An event time later than the engine clock is capped at the clock, so a future-dated report cannot
open the next day early. 00:00:00.000 belongs to the new day.

**Closing and opening.** On the first accepted event of a new UTC day, the old ledger is closed
(kept in `closedDays`) **before** the event is applied. The new day opens with:
- `D` = cash at rollover and `E0` = cash + L (missing L counts as 0), both frozen for the day;
- limits recomputed with `limitsFor(D, E0)`;
- the buy count, gross spend and F reset to 0.

`DAY_ROLLOVER` traces both days, D, E0, L, every limit, the carried reservations and pending slots,
and the free cash and spend remaining at open.

**What carries over unchanged:** reservations (including UNKNOWN orders' full reservations), pending
entry slots, positions, latched exits, signal arms and cooldowns, and `riskHalted`. Carried
reservations count against the new day's free cash, exposure, spend remaining and quota sum. D is
the full cash: a reservation never debits cash, and the spend-remaining formula
(D − gross spend − reservations) already subtracts it, so it is not subtracted twice.

**Which day a fill belongs to.** A fill is booked to the day it executed. A first fill after midnight
counts as a buy in the new day, converting the carried slot there. A fill that executed before the
current day began but arrived after the rollover cannot go back into a closed day. It is booked to
the current day and traced as `FILL_FROM_PREVIOUS_DAY`; this is the conservative choice, because it
counts against today's limits.

**Baseline guard.** If any position is held at rollover, the new day's E0 is provisional, and new
entries are blocked with `NO_DAY_BASELINE` (right after `NEEDS_RESUME` in the guard order) until a
`VALUATION` arrives in the new day. That valuation sets E0 = C − F + L, so the loss is exactly 0 at
that moment and a deposit made before it is neither counted twice nor reported as a loss. It is
traced as `DAY_BASELINE_SET`. If nothing is held at rollover, L = 0 is exact and no valuation is
needed. Exits and reconciliation are never blocked by this guard.

**Risk halt.** The halt does not clear at rollover. Page 3 lists only what cannot clear it (restart,
price recovery, deposit) and gives no reset rule, so for now it needs an owner decision (see design
note A).

## Concurrency

`engine.submit(event)` is the admission boundary. Two layers protect the 100-buy quota and the
money limits against concurrent asynchronous requests:

1. **Check and reserve with no `await` in between.** `handle()` runs the guards, sizing,
   reservation and order record in one synchronous block, so by the time anything awaits (the
   exchange send), the reservation already exists and later checks can see it.
2. **A serial queue** (`src/serial-queue.ts`). The next event does not start until the previous
   one has completely finished, including its awaited dispatch. This also keeps fills, outcomes
   and saves in arrival order, and it still protects if someone later adds an `await` in the
   wrong place.

Node runs one piece of JavaScript at a time, so a race can only happen at an `await`. The
dangerous pattern is "check → await → write": two requests both pass the check before either one
writes its reservation.

Lock experiment (step 4). With 99 filled buys, two crossings on different contracts were sent
concurrently through `submit()` using an adapter that awaits between steps. `engine.ts` was patched
temporarily for each variant and then restored:

| Variant | Result |
| --- | --- |
| Real code (lock, reserve before any await) | 1 BUY, 1 reservation; the other crossing gets `QUOTA_FULL` |
| Lock removed | Still 1 BUY: the reservation already existed before the first `await`. Only the ordering assertion failed (B ran during A's send). |
| Reservation moved to after the send (a bug), lock kept | 1 BUY: the lock covered for the bug |
| Reservation after the send and no lock | **2 BUYs**: a 101st buy would be possible |

A double buy needs both layers to fail. The committed test (`test/t4-quota.test.ts`) asserts the
single dispatch, the `QUOTA_FULL` skip and the ordering, so removing the lock makes it fail.

## T1–T6 checklist

| Group | Status | Notes |
| --- | --- | --- |
| T1 Signal lifecycle and consumed skips | Implemented | `test/t1-signal.test.ts`: every T1 case on page 4 |
| T2 Fee-inclusive sizing and selling depth | Implemented | `test/t2-sizing.test.ts`: qty 6 / 486 reserved, entry book reference, absent/insufficient depth skips, deposit, fills/fee reconciliation and a sale never raise D, the 500 allocation or gross spend |
| T3 Fixed, latched exits | Implemented | `test/t3-exit.test.ts`: equality (474) no exit, 473 and 78 exit, partial sale + 85 rebound stays latched, retry exactly 2 s after TERMINAL priced from the fresh bid, 75 bid → 73, floor at 1, no bids, stale book, no overselling, reference and latch survive save/load |
| T4 Quota, exposure and concurrent requests | Implemented | Concurrent crossings at 99 (one admitted, the other `QUOTA_FULL`), the quota formula, total/per-game caps at equality and one cent above (with pending reservations and two tickers in one game), and slots are tested. Partial first fill → 100th count, later fills add no count, zero fill releasing the slot, and a protective exit at 100 buys are also tested |
| T5 Unknown outcomes and restart | Implemented | `test/t5-unknown.test.ts`: UNKNOWN buy → save → rebuild keeps cash/quota/exposure, no resend, no re-entry, no entries until RESUME; partial fill + terminal remainder + replayed fill apply once; UNKNOWN exit blocks duplicate sells; write-ahead crash during send reloads as UNKNOWN |
| T6 Modes and loss halt | Implemented | `test/t6-modes.test.ts`: Pause from all five modes plus repeated EXIT_ONLY pauses; writes traced per mode (OFF/DEMO none, STOPPING only cancels); L = 75 halts at equality, L = 76 does not; a $100 allocation does not hide the loss; the halt blocks buys, keeps latched exits, closes nothing and survives save/load, RESUME, START, deposits and price bounces |

## Time spent

Tracked automatically through Claude Code hooks in `TIME_LOG.jsonl`; run `npm run time` for the report.
*(Final figure to be filled in at submission.)*

## Known limitations

- The liquidation value L comes from fixtures (`VALUATION` events) and is not re-marked between them.
  Production would value positions continuously (see design note B).
- **The risk halt has no reset path.** It survives rollover, and resetting it needs an owner decision.
- DEMO has no separate ledger; it only guarantees no production writes.
- *(more to be filled in)*

## AI and library disclosure

- **AI:** Claude Code (Claude Opus) helped with scaffolding, types, helpers and tests. Its output was
  checked with `npm run typecheck`, the Vitest suite and manual review. *(Details to be completed.)*
- **Libraries** (dev only):
  - `typescript`: static types
  - `vitest`: test runner
  - `tsx`: runs TypeScript scripts (replay) without a build step
  - `@types/node`: Node type definitions
- **Panel libraries** (`panel/package.json`): `react` and `react-dom` (UI), `vite` and
  `@vitejs/plugin-react` (dev server and build), `typescript`, `@types/react` and
  `@types/react-dom`.
