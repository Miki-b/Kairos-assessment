# Kairos – safe trading simulation (candidate assessment)

A local, event-driven strategy engine with a scripted mock exchange, deterministic fixtures, a replay
runner and a small read-only React/Vite status panel. **Simulation only:** no exchange connection,
credentials, real or demo trading. "LIVE" is just a simulated mode name.

> Status: work in progress. Implemented: event intake, entry signal, sizing, atomic admission, the
> daily quota, exposure caps, buy fills and order outcomes (including UNKNOWN), JSON save/load and
> RESUME. Not yet: exits and sell fills (step 6), PAUSE/STOP and the loss halt (step 7), replay and panel.

## Commands

| What | Command |
| --- | --- |
| Install | `npm ci` |
| Type check | `npm run typecheck` |
| Tests | `npm test` |
| Replay (exports to `out/`) | `npm run replay` *(placeholder, not implemented yet)* |
| Panel | *(not created yet; will live in `panel/`)* |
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
panel/          React + Vite status panel (separate package.json)
docs/           design notes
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
  is: mode LIVE → not risk-halted → no pending resume → one intent/position per contract →
  fresh book → an ask exists (`NO_ASK`) → best ask ≤ 80¢ → planned qty ≥ 1 → qualifying
  YES depth ≥ planned qty.
- Sizing uses the worst case of 81¢ per contract (80¢ cap + 1¢ fee) for every limit. The limits
  are: 1% of D, free cash, remaining daily spend, total and per-game exposure, 20 slots, and the
  YES ask quantity at ≤80¢. The trace reports the limit that set the quantity.
- New state starts in mode `OFF`; tests and replays set the mode explicitly.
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
  carry `filledQty`. If it reports more fills than have been received, 81¢ per missing contract
  stays reserved (`AWAITING_FILLS`) until they arrive. If it reports fewer than were applied, the
  applied fills win. The unused reservation is released once, and then the reservation is deleted.
  A whole-order zero fill also frees the slot and starts the 60 s cooldown. Outcomes that arrive
  after `TERMINAL` are ignored.
- **Persistence.** `saveState` writes JSON to a temp file and renames it over the target, so a save
  is atomic. `loadState` checks `schemaVersion` and the required keys, keeps unresolved orders and
  reservations as they are, sends nothing, and sets `needsResume`. Only an operator `RESUME`
  clears it, and `RESUME` never clears a risk halt. Persistence lives outside the engine, which
  does no I/O. Callers save after `submit()` resolves.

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
| T2 Fee-inclusive sizing and selling depth | Partial | Sizing (qty 6 / 486 reserved), entry book, absent/insufficient depth, deposit, and fills/fee reconciliation never raising D are tested. Not yet: a sale never raises D (step 6) |
| T3 Fixed, latched exits | Not started | |
| T4 Quota, exposure and concurrent requests | Partial | Concurrent crossings at 99 (one admitted, the other `QUOTA_FULL`), the quota formula, total/per-game caps at equality and one cent above (with pending reservations and two tickers in one game), and slots are tested. Partial first fill → 100th count, later fills add no count, and zero fill releasing the slot are also tested. Not yet: protective exit at 100 buys (step 6) |
| T5 Unknown outcomes and restart | Partial | `test/t5-unknown.test.ts`: UNKNOWN buy → save → rebuild keeps cash/quota/exposure, no resend, no re-entry, no entries until RESUME; partial fill + terminal remainder + replayed fill apply once. Not yet: UNKNOWN exit blocks duplicate sells (step 6) |
| T6 Modes and loss halt | Not started | |

## Time spent

Tracked automatically through Claude Code hooks in `TIME_LOG.jsonl`; run `npm run time` for the report.
*(Final figure to be filled in at submission.)*

## Known limitations

*(to be filled in)*

## AI and library disclosure

- **AI:** Claude Code (Claude Opus) helped with scaffolding, types, helpers and tests. Its output was
  checked with `npm run typecheck`, the Vitest suite and manual review. *(Details to be completed.)*
- **Libraries** (dev only):
  - `typescript`: static types
  - `vitest`: test runner
  - `tsx`: runs TypeScript scripts (replay) without a build step
  - `@types/node`: Node type definitions
