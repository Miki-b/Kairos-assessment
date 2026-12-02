# Kairos – safe trading simulation (candidate assessment)

A local, event-driven strategy engine with a scripted mock exchange, deterministic fixtures, a replay
runner and a small read-only React/Vite status panel. **Simulation only:** no exchange connection,
credentials, real or demo trading. "LIVE" is just a simulated mode name.

> Status: work in progress. Implemented: event intake, entry signal, sizing, atomic admission, the
> daily quota, exposure caps, fills and order outcomes (including UNKNOWN), write-ahead JSON
> persistence, fixed latched exits, modes and operator actions, the loss halt with its next-day reset,
> DATA_HALT, local-day rollover with a dated ledger, the replay runner with fixtures, and a read-only
> React/Vite panel. Aligned with Scenario 1 where the brief is silent (see "Brief vs Scenario 1").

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
test/           tests: book/config helpers, one file per public group t1..t6, day rollover,
                Scenario 1's acceptance tests (scenario1.test.ts), replay and panel helpers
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
- **Turnover guard: today's gross buy debits + active buy reservations ≤ D.** Remaining spend is
  D − grossBuySpend − open reservations. The brief names this limit without a value; Scenario 1
  section 3 defines it exactly like this.
- Signal: the first accepted trade for a ticker never counts as a crossing (it has no previous
  price). A crossing exactly at the arm expiry is valid. An expired arm does not start a cooldown,
  but a skip does. After the cooldown ends, a new ≤79¢ trade is needed: a low that arrived
  *during* the cooldown does not count.
- Entry guards run in a fixed order, and the first one that fails is the skip reason. The order
  is: mode allows entries (`MODE_NOT_LIVE`) → `RISK_HALTED` → `NEEDS_RESUME` →
  `NO_VALID_BASELINE` → `DATA_HALT` → one intent/position per contract → quota
  (`ENTRY_LIMIT_REACHED`) → fresh book → an ask exists (`NO_ASK`) → best ask ≤ 80¢ → planned qty ≥ 1 →
  qualifying YES depth ≥ planned qty. The block-reason names follow Scenario 1 section 4.
- Sizing uses the worst case of 81¢ per contract (80¢ cap + 1¢ fee) for every limit. The limits
  are: 1% of D, free cash, remaining daily spend, total and per-game exposure, 20 slots, and the
  YES ask quantity at ≤80¢. The trace reports the limit that set the quantity.
- New state starts in mode `OFF`; tests and replays set the mode explicitly.
- Modes, where the brief is silent (the safer choice was taken each time):
  - **Exits in every mode.** The exit stop is evaluated and may latch in every mode. A latch is
    state, not a write, and it means a position past its stop is sold as soon as selling is
    allowed again.
  - **STOP from OFF or DEMO is rejected.** STOPPING sends cancels, a write those modes must not gain.
  - **START and RESUME fail while halted** (traced `MODE_TRANSITION_REJECTED`, `why: RISK_HALTED`).
  - **EXIT_ONLY cancels open buys once.** The brief's "cancels/reconciles pending buys" is
    implemented as one CANCEL per open buy when EXIT_ONLY is entered; the reservation is held until
    TERMINAL.
  - **DEMO has no ledger of its own.** It only guarantees no production writes; a separate demo
    ledger is not implemented. Switching to DEMO is rejected while live positions or unresolved
    orders exist (Scenario 1 section 4).
- **Valuation and DATA_HALT** (`src/valuation.ts`). L comes from `VALUATION` events (the brief lets
  fixtures supply a conservative L). A supplied valuation is valid only while it is at most 2 s old
  (like the books it stands for) and no fill has changed positions since. With nothing held, L = 0
  is exact. With positions held and no valid valuation, entries are blocked with `DATA_HALT` and the
  loss is **not** computed (Scenario 1 section 3A: never fabricate a zero valuation). Exits with fresh
  books continue. Clearing DATA_HALT never clears `RISK_HALTED`.
- Loss halt:
  - **Only a verified loss halts.** No valid baseline or DATA_HALT means no loss evaluation.
  - **Only the brief's mode change.** The brief says "LIVE becomes EXIT-ONLY; OFF/DEMO/STOPPING do
    not gain write permissions", so the halt changes only LIVE.
  - **Same local day: nothing clears it.** On a later local day, an explicit `CLEAR_RISK_HALT`
    succeeds only with a valid day baseline, no unresolved or UNKNOWN orders, a verified loss below
    the threshold, and exposure within the total and every per-game cap (Scenario 1 section 3A).
    It does not change the mode (RESUME is still needed for LIVE), and the `LOSS_HALT` incident stays
    in the trace.
- **Admission boundary:** `engine.submit(event)` is the safe entry point. It runs events one at a
  time through an in-process serial queue (`src/serial-queue.ts`). Inside one event, the guards,
  sizing, reservation and order record are all synchronous (`handle()`), and only then are the
  commands sent to the exchange adapter, which may await. `handle()` remains for synchronous tests.
  If the adapter throws, the order stays `SENDING` and keeps its reservation until an outcome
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
  the order. After loading, `engine.recover()` resets entry arming (`ARM_RESET`, cause `RESTART`)
  and traces `RECOVERED`.
- **Entry arming resets** (Scenario 1 section 2) on restart, Pause, Stop, day rollover and stale
  market data for that contract. The arm and the previous trade price are cleared, so fresh
  qualifying events are needed. Cooldowns, consumed crossings, UNKNOWN orders, positions, exit latches
  and risk flags are never reset.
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
  - **Alerts:** the first blocked or uncertain attempt of a latched exit traces `EXIT_ALERT`, and
    `EXIT_URGENT` follows once if it is still unresolved 30 s later; both once per exit intent.
  - **What does not stop an exit:** the buy quota, slots, `needsResume`, a missing day baseline
    and DATA_HALT.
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
| PAUSE | → EXIT_ONLY | unchanged (no-op) | rejected | rejected | rejected |
| START | rejected | rejected | → LIVE | → LIVE | rejected |
| STOP | → STOPPING | → STOPPING | rejected | rejected | unchanged |
| RESUME | unchanged | → LIVE | unchanged | unchanged | unchanged |
| DEMO | → DEMO if flat | → DEMO if flat | → DEMO if flat | unchanged | rejected |
| CLEAR_RISK_HALT | no mode change; see Loss halt | | | | |

START and RESUME are rejected while risk-halted. Otherwise RESUME clears `needsResume`. A rejected
action leaves the mode unchanged, which satisfies both the brief ("leaves OFF/STOPPING unchanged")
and Scenario 1 ("disable or reject it"). STOPPING becomes OFF automatically (actor `engine`) only
once every order is terminal and all reported fills are applied. Every transition is traced with `from`, `to`, `actor` and `cause`. Rejected
actions are traced as `MODE_TRANSITION_REJECTED` and never throw. CANCEL commands are sent at
most once per order, and the reservation is kept until a TERMINAL outcome arrives.

**Loss halt.** loss = max(0, E0 + F − C − L), recomputed after every fill, external flow and
valuation. When loss ≥ 5% of E0 (2,500¢; equality halts), `riskHalted` is set and `LOSS_HALT` is
traced with every term. Only LIVE changes mode (to EXIT_ONLY, which cancels pending buys).
OFF/DEMO/STOPPING keep their mode, so they gain no write permission. Positions are not sold because
of the halt; already-latched exits keep selling where the mode allows it. The halt is saved to disk,
and RESUME, START, recovery, midnight, a deposit or a valuation that bounces back cannot clear it.
Only `CLEAR_RISK_HALT` on a later local day can, with every condition met (see Assumptions).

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
| `out/snapshot.json` | What the panel reads: mode, `riskHalted`, `needsResume`, current entry blockers, a day summary (timezone, D, E0, baseline, limits, cash, reservations, free cash, F, L, DATA_HALT, loss, buys out of 100, gross spend, exposure, slots), the dated ledgers of earlier days, per-ticker summaries (position, B_entry and the current B for the owned qty, latch/exit state, P&L, signal, open orders), the full state, and the full trace |
| `out/trace.jsonl` | One audit record per line: `n`, `at`, `decision` (COMMAND/SKIP/BLOCK/IGNORE/SIGNAL/STATE), `reason`, `eventId`, `ticker`, `command`, `values` |
| `out/state.json` | The durable state file, written ahead of every send and at the end |

**Fixture format** (`fixtures/*.json`). Every step has `at` (an ISO time or epoch ms; the clock is
set to it) and an optional `note`. Event IDs, sequence numbers and fill IDs are generated when
omitted, so fixtures can be typed by hand.

```json
{ "name": "...", "config": { "localDay": "2026-11-30", "timezone": "UTC", "openingCashDCents": 50000,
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
| `START`, `PAUSE`, `RESUME`, `STOP`, `DEMO`, `CLEAR_RISK_HALT` | optional `actor` |
| `SCRIPT` | `ticker`, `respond`: how the mock answers the next order on that ticker, e.g. `[{"type":"FILL","qty":4,"priceCents":80},{"type":"TERMINAL","filledQty":4}]` |
| `RESTART` | Saves the state, discards the engine, loads from the file (`needsResume` set, nothing resent), resets arming and traces `RECOVERED` |

Order IDs are deterministic (`order-1`, `order-2`, ... in send order), so later steps can refer
to them.

Fixtures:
- **`demo-day.json`** tells one day in order: a low arms, a crossing buys 6 and 4 fill, a
  valuation, a book drop latches the exit (sell at bid − 2, partial), a rebound inside the 2 s wait,
  then the retry and flat → cooldown. Next come a skipped signal (`ASK_ABOVE_CAP`), an UNKNOWN buy,
  Pause (with a cancel), a restart, reconciliation plus a duplicate fill, Resume, and a midnight
  rollover with a valid baseline. Just after midnight a crossing is blocked by `DATA_HALT`, because
  the valuation of the held contracts is too old; a fresh valuation then lets day 2's first buy
  through.
- **`loss-halt.json`** uses the T6 numbers and ends halted. RESUME and a same-day `CLEAR_RISK_HALT`
  are both refused.

## Panel

`panel/` is a separate React + Vite + TypeScript package, read-only and with no UI library. It loads
`panel/public/snapshot.json`; a demo-day copy is committed, so `npm run panel` works right after
install. Use **Load snapshot…** to open any other snapshot (for example
`docs/sample-run-loss-halt/snapshot.json`) without rebuilding. The snapshot types come from
`src/status.ts` and `src/types.ts` through type-only imports, so they are not duplicated and no
engine code is bundled.

What it shows:
- **Status bar:** mode, risk halt, needs-resume, local day, last event time, and the current
  entry-block reasons (`RISK_HALTED`, `DATA_HALT`, `NO_VALID_BASELINE`, `ENTRY_LIMIT_REACHED`, ...).
- **Day card:** local day and timezone, D, E0 (flagged when there is no valid baseline), the 1%
  limit, cash, open reservations, free cash, F, L (flagged `DATA_HALT`), position slots used of 20,
  exposure, loss against the halt threshold ("not verifiable" when it cannot be computed), buys used
  out of 100 (plus pending), and gross spend against D.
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

`src/day.ts`. Days are local dates in the configured IANA timezone (`timezone` in the initial state
or fixture config, default `UTC` as the brief says; computed with `Intl`, no extra library). The day
is the date of **event time**, not the wall clock:
- trades, books and fills use `executedAtMs`;
- order outcomes use `receivedAtMs`;
- operator actions, flows and valuations use `atMs`.

An event time later than the engine clock is capped at the clock, so a future-dated report cannot
open the next day early. 00:00:00.000 belongs to the new day.

**Opening a day** (Scenario 1 section 3). On the first accepted event of a new local day, the old
ledger is filed under `pastDays` **before** the event is applied. The new day opens with:
- **D = cash − active buy reservations**, frozen for the day. Purchases, sales, deposits and
  releases never recalculate it.
- **E0 = cash + L**, from a valid midnight valuation, or L = 0 exactly when nothing is held. Without
  one, the day has **no valid baseline**: new entries are blocked with `NO_VALID_BASELINE` for the
  whole day, and a later valuation never sets one ("do not invent a later baseline").
- Limits recomputed with `limitsFor(D, E0)`, and the buy count, gross spend and F reset to 0.
- Entry arming reset (`ARM_RESET`, cause `DAY_ROLLOVER`).

`DAY_ROLLOVER` traces both days, C, D, E0, L, every limit, the carried reservations and pending slots,
and the spend remaining at open.

**What carries over unchanged:** reservations (including UNKNOWN orders' full reservations), pending
entry slots, positions, latched exits, cooldowns and `riskHalted`. Carried reservations count against
the new day's free cash, exposure, spend remaining and quota sum. Subtracting reservations from D
and also counting them in the turnover guard is deliberate in Scenario 1: two separate budget
constraints, not a double cash debit.

**Dated ledger.** Each buy fill's cost and fees go to the local day of its **execution** time, not
receipt. A late report for an earlier day corrects that day's ledger in `pastDays`
(`LATE_FILL_DATED`); a duplicate report changes nothing. Cash is a running balance and moves when the
fill is applied. The buy count goes on the order's **earliest actual fill date**; if an earlier fill
arrives after a later one, the count moves (`BUY_COUNT_REDATED`). An order whose first-fill date is
unknown at midnight holds one provisional slot in the new day:
- a verified prior-day first fill removes it and counts only on the prior day;
- a current-day first fill converts it to today's count;
- a whole-order zero fill releases it with no count.

**Risk halt.** Midnight does not clear it. See Loss halt for the next-day `CLEAR_RISK_HALT`.

## Brief vs Scenario 1

Precedence: where the assessment brief states a rule, the brief wins. Where it is silent or defers
to Scenario 1, Scenario 1 wins over our earlier assumptions.

| Topic | Brief | Scenario 1 | Followed |
| --- | --- | --- | --- |
| Dollar figures | Page 2: 1% of $500 = $5, loss 5% = $25, caps $100 / $10 | Examples use $10, $50, $200, $20 (they fit $1,000, not the stated $500) | **Brief** (it says to use page 2 "regardless of the source's inconsistent dollar examples"); Scenario 1 tests are scaled by 1/2 |
| Development fee | (not compensation terms) | $500 total vs M1 $450 + M2 $170 = $620; "Pay $250" for M1; "$500 total and two $250 milestones" | Not code; listed in design note A |
| Day boundary | "local day UTC" | Owner's configured timezone | **Brief** as the default (`UTC`), configurable like Scenario 1 |
| Opening D | "frozen daily", nothing about reservations | D = allocated cash − active buy reservations | **Scenario 1** (brief silent) |
| Turnover guard | Limit named, no value | Gross debits + reservations ≤ D | **Scenario 1** |
| Fill dating and buy count | "Any positive fill counts a distinct buy order once" | Debits by execution date; count on earliest fill date; provisional slot | **Scenario 1** (compatible with the brief) |
| Midnight baseline | Asks why a missing baseline blocks entries | Block that day's entries; never invent a later baseline | **Scenario 1** (replaces our step-8 "baseline set by a later valuation") |
| Valuation L | Fixtures may supply L; depth valuation out of scope | L from fresh depth; missing/stale → DATA_HALT, never 0 | Both: L from fixtures, **DATA_HALT** when not valid |
| Loss-halt reset | Lists what cannot clear it | Same day nothing; next day explicit owner re-enable with conditions | **Scenario 1** (`CLEAR_RISK_HALT`) |
| START/RESUME while halted | Silent | Same-day resume fails | **Scenario 1** (rejected with a reason) |
| Pause from OFF/STOPPING | "leaves unchanged" | "disable or reject it and leave the source mode unchanged" | Both: rejected, mode unchanged |
| Pause in DEMO | "cannot activate production management" | Production Pause unavailable | Rejected |
| Arming resets | Silent | Reset on restart, pause, rollover, stale data | **Scenario 1** |
| Switch to DEMO | Separate ledger | Rejected while live positions/orders exist | **Scenario 1** (the DEMO ledger itself is not implemented) |
| Exit alerts | Silent | Alert first blocked exit, urgent after 30 s, per intent | **Scenario 1** (trace only; no email) |
| Sell API-error backoff | Silent | 2/4/8/16/30 s | Not implemented: the mock has no API errors (limitation) |
| Fees | Mock 1¢ per contract per side | Kalshi fee schedule | **Brief** |
| Panel controls | "no control buttons are required" | Enable LIVE, Pause, Stop All Trading | **Brief**: read-only, buttons shown disabled |
| Email notifications, ownership review, worker fencing, market closure/settlement | "No ... email service"; production readiness only in note B | Required for Milestone 2 | **Brief**: out of scope, listed in Known limitations and design note B |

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
| Real code (lock, reserve before any await) | 1 BUY, 1 reservation; the other crossing gets `ENTRY_LIMIT_REACHED` |
| Lock removed | Still 1 BUY: the reservation already existed before the first `await`. Only the ordering assertion failed (B ran during A's send). |
| Reservation moved to after the send (a bug), lock kept | 1 BUY: the lock covered for the bug |
| Reservation after the send and no lock | **2 BUYs**: a 101st buy would be possible |

A double buy needs both layers to fail. The committed test (`test/t4-quota.test.ts`) asserts the
single dispatch, the `ENTRY_LIMIT_REACHED` skip and the ordering, so removing the lock makes it fail.

## T1–T6 checklist

| Group | Status | Notes |
| --- | --- | --- |
| T1 Signal lifecycle and consumed skips | Implemented | `test/t1-signal.test.ts`: every T1 case on page 4 |
| T2 Fee-inclusive sizing and selling depth | Implemented | `test/t2-sizing.test.ts`: qty 6 / 486 reserved, entry book reference, absent/insufficient depth skips, deposit, fills/fee reconciliation and a sale never raise D, the 500 allocation or gross spend |
| T3 Fixed, latched exits | Implemented | `test/t3-exit.test.ts`: equality (474) no exit, 473 and 78 exit, partial sale + 85 rebound stays latched, retry exactly 2 s after TERMINAL priced from the fresh bid, 75 bid → 73, floor at 1, no bids, stale book, no overselling, reference and latch survive save/load |
| T4 Quota, exposure and concurrent requests | Implemented | Concurrent crossings at 99 (one admitted, the other `ENTRY_LIMIT_REACHED`), the quota formula, total/per-game caps at equality and one cent above (with pending reservations and two tickers in one game), and slots are tested. Partial first fill → 100th count, later fills add no count, zero fill releasing the slot, and a protective exit at 100 buys are also tested |
| T5 Unknown outcomes and restart | Implemented | `test/t5-unknown.test.ts`: UNKNOWN buy → save → rebuild keeps cash/quota/exposure, no resend, no re-entry, no entries until RESUME; partial fill + terminal remainder + replayed fill apply once; UNKNOWN exit blocks duplicate sells; write-ahead crash during send reloads as UNKNOWN |
| T6 Modes and loss halt | Implemented | `test/t6-modes.test.ts`: Pause from all five modes (OFF/STOPPING/DEMO rejected, unchanged) plus repeated EXIT_ONLY pauses; writes traced per mode (OFF/DEMO none, STOPPING only cancels); L = 75 halts at equality, L = 76 does not; a $100 allocation does not hide the loss; the halt blocks buys, keeps latched exits, closes nothing and survives save/load and price bounces; RESUME/START fail while halted |
| Scenario 1 acceptance | Implemented | `test/scenario1.test.ts` (scaled to the brief's $500): midnight spending Branch A/B with known and delayed receipt, rollover entry slots, risk arithmetic with a deposit, exposure boundary, arming resets, DATA_HALT, next-day `CLEAR_RISK_HALT`, exit alerts, DEMO switch, STOPPING completion |

## Time spent

Tracked automatically through Claude Code hooks in `TIME_LOG.jsonl`; run `npm run time` for the report.
*(Final figure to be filled in at submission.)*

## Known limitations

- **L is supplied, not computed.** It comes from fixtures (`VALUATION` events). Production would
  value positions from fresh depth every second (design note B). Without a fresh valuation while
  holding, entries stop at `DATA_HALT`.
- **E0 after a late prior-day fill.** A fill dated to yesterday but received after midnight is booked
  to yesterday's ledger, but today's frozen E0 (C + L at midnight) is not restated.
- **No sell backoff.** The 2/4/8/16/30 s backoff for exchange API errors is not implemented, because
  the mock has no API errors.
- **Alerts are event-driven.** `EXIT_URGENT` is raised when the exit is next evaluated after 30 s;
  there is no timer, and no email or in-app notification.
- **No demo ledger.** DEMO only guarantees no production writes.
- **After a restart while halted, `needsResume` stays set** until the halt is cleared on a later day.
  It only blocks entries, which the halt blocks anyway.
- **No protective-only start.** There is no "start EXIT_ONLY from OFF while halted" action: START
  fails while halted.
- **Out of scope:** ownership review and manual-trade quarantine, market closure and settlement,
  worker fencing, and Stop All Trading confirmation (brief: production readiness belongs in design
  note B).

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
