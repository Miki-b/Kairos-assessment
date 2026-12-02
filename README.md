# Kairos – safe trading simulation (candidate assessment)

An event-driven strategy engine for the brief's "Scenario 1" rule (arm at ≤79¢, enter on a crossing to 80¢, fixed latched exit). It has a scripted mock exchange, deterministic fixtures, a replay runner and a read-only React/Vite status panel. **Simulation only:** no exchange connection, credentials, or real or demo trading. "LIVE" is just a simulated mode name.

## Quick start

Requires Node.js 20 or later (developed on 22.17.0) and npm.

| What | Command |
| --- | --- |
| Install | `npm ci` |
| Type check | `npm run typecheck` |
| Tests | `npm test` |
| Replay demo day (writes `out/`) | `npm run replay -- fixtures/demo-day.json` |
| Replay loss halt | `npm run replay -- fixtures/loss-halt.json out/loss-halt` |
| Panel: install | `npm ci --prefix panel` |
| Panel: load the replay | `npm run panel:data` (copies `out/snapshot.json`; or pass a path) |
| Panel: run | `npm run panel`, then open http://localhost:5173 |
| Panel: build | `npm run panel:build` (panel typecheck + `vite build` into `panel/dist/`) |
| Time report | `npm run time` |

Committed sample outputs, so nothing needs to be run to review them: `docs/sample-run/` (demo day) and `docs/sample-run-loss-halt/`, each with `snapshot.json` and `trace.jsonl`. The design notes are `docs/design-note-a.md` (requirement review) and `docs/design-note-b.md` (rollover and production readiness).

## Architecture

| File | Role |
| --- | --- |
| `src/types.ts` | Events, commands, modes, the durable `EngineState` (plain JSON) and trace reason codes |
| `src/config.ts` | The brief's page-2 profile in integer cents; `limitsFor(D, E0)` |
| `src/clock.ts` | Injected clock; `TestClock` for tests and replay (no real sleeps) |
| `src/engine.ts` | `Engine`: intake checks, dispatch, entry guards, buy admission; `submit()` (serial queue, write-ahead hook, send); `recover()` |
| `src/serial-queue.ts` | In-process serial queue: one event at a time |
| `src/signal.ts` | Pure arm/crossing/cooldown state machine; arming resets |
| `src/sizing.ts` | Quantity from every limit; exposure, reservations, slots |
| `src/book.ts` | Pure book math: YES asks from NO bids, best bid, qualifying depth, B(q), freshness |
| `src/orders.ts` | Fills and outcomes; reservation release; dated ledger and buy-count dating; sell accounting |
| `src/exits.ts` | Fixed latched stop, IOC sells at bid − 2, retries, exit alerts |
| `src/modes.ts` | Mode rules and operator transitions as data; loss halt; `CLEAR_RISK_HALT` |
| `src/valuation.ts` | Valid L, `DATA_HALT`, daily loss terms |
| `src/day.ts` | Local day (IANA timezone), rollover, dated ledgers |
| `src/persistence.ts` | Atomic JSON save; load with `SENDING` → `UNKNOWN` and `needsResume` |
| `src/state.ts`, `src/context.ts` | Initial state; the per-event context passed to the modules |
| `src/status.ts` | Read-only views: entry blockers, day and ticker summaries, snapshot, trace lines |
| `src/exchange/` | Adapter interface; `MockExchange` (scripted replies delivered through `submit()`) |
| `src/replay.ts`, `src/replay/` | Replay CLI, fixture format and parser, runner |
| `panel/` | React + Vite read-only panel (separate package) |

**Event flow.**
- **Entries:** `submit(event)` → intake (duplicate ID, then for market data: sequence, future timestamp, staleness) → day rollover check → dispatch. A trade goes to the signal; on a crossing, the entry guards run, then sizing, then the depth check, then the reservation and order record. Then `beforeSend` (write-ahead save), then the adapter sends.
- **Exchange reports:** fills and outcomes update the order, then the dated ledger and reservations, then the position. After that the exit check runs, then the loss-halt check.
- **Market data:** books and trades also run the exit check.

## Requirements checklist

Everything below is **implemented**; nothing is partial or missing in T1–T6. 136 tests in 12 files, all passing (also verified from a clean clone).

| Group | Rule | Implemented in | Tests (`test/…`) |
| --- | --- | --- | --- |
| T1 | Arm ≤79 for 60 s, cross <80 → ≥80, inclusive expiry, consumed skips, cooldown + new low | `signal.ts`, `engine.ts` | `t1-signal`: "79 -> 80 produces exactly one buy…", "already-high startup…", "…exactly at arm expiry…", "81 ask at crossing skips; a later 80 ask does not revive it…", duplicates, out-of-order, stale |
| T2 | 1%-of-D fee-inclusive sizing, depth ≥ max(1, bid − 2) or skip, frozen D | `sizing.ts`, `book.ts`, `engine.ts` | `t2-sizing`: "D=$500 … qty 6, reservation 486, entry book stored", absent/insufficient depth, deposit/sale/fees never raise D; `book.test.ts` |
| T3 | B(q) < B_entry(q) latches; sell at max(1, bid − 2); 2 s retry; no overselling | `exits.ts`, `orders.ts` | `t3-exit`: equality 474 no exit, 473/78 exit, partial sale + 85 rebound stays latched, 75 → 73, no bids, stale, oversell, survives save/load |
| T4 | filled + pending + 1 ≤ 100, atomic under concurrency; caps at equality | `engine.ts`, `serial-queue.ts`, `sizing.ts` | `t4-quota`: "99 filled buys + two concurrent … exactly one…", partial first fill → 100th, zero fill releases, exit at 100, total/per-game caps at equality and +1¢ |
| T5 | UNKNOWN keeps obligations, never resent; restart needs RESUME; fills apply once; write-ahead | `orders.ts`, `persistence.ts`, `engine.ts` | `t5-unknown`: UNKNOWN across save/rebuild, partial + terminal + replayed fill, UNKNOWN exit, "crash during send…" |
| T6 | Pause from every mode; writes per mode; loss = max(0, E0 + F − C − L) ≥ 5% halts | `modes.ts`, `valuation.ts` | `t6-modes`: Pause in all five modes, writes in LIVE/EXIT_ONLY/OFF/DEMO/STOPPING, L 75 halts, L 76 doesn't, the $100 deposit, the halt persists |
| Scenario 1 | Midnight spending, rollover slots, risk arithmetic, exposure boundary (scaled ½), arming resets, DATA_HALT, halt reset, alerts, DEMO switch | `day.ts`, `orders.ts`, `valuation.ts`, `modes.ts`, `exits.ts` | `scenario1`: "Branch A/B (known/delayed receipt)", rollover entry-slot tests, "…risk arithmetic test (scaled 1/2…)", "…exposure boundary test…", loss-halt reset tests |
| Other | Rollover, timezone, replay determinism, panel helpers | `day.ts`, `replay/`, `panel/src/` | `day-rollover`, `replay` ("is deterministic…"), `panel` |

**Deliberate rule-breaking checks.** For each group I broke rules temporarily and confirmed the right tests failed, then restored the code byte for byte:
- **T1/T2:** an exclusive arm expiry; resizing to the available depth.
- **T5:** counting every fill as a buy; never marking fills as seen; loading without `needsResume`; releasing the whole reservation at TERMINAL.
- **T3:** equality triggering the exit; no latch; no 2 s wait; selling at the best bid; loading `SENDING` as-is.
- **T6:** equality not halting; the halt forcing EXIT_ONLY in every mode; RESUME re-enabling LIVE while halted; OFF allowed to sell; ignoring F.
- **Rollover:** dropping reservations at midnight; clearing the halt; carrying the count; trusting future times.
- **Scenario 1:** D = cash; spending and the buy count booked by receipt day; no arm reset; L = 0 while holding.

There is also the lock experiment under Concurrency.

## Assumptions

- **Units:** money is integer cents and time is epoch ms. Percentages are `floor(amount × bps / 10000)`, which never loosens a limit; with page-2 values the results are exact (500 / 2,500 / 10,000 / 1,000).
- **Events:** the brief's suggested shapes, plus a `kind` field. `ACCEPTED` (an acknowledgement, never a fill) and a cumulative `filledQty` on TERMINAL were added. `EXTERNAL_FLOW` (F) and `VALUATION` (L) are events.
- **Intake:** duplicate IDs are ignored for every event. Sequence, future-timestamp and freshness checks (`now − executedAt ≤ 2000` ms; exactly 2000 is fresh) apply to market data only, so a late fill is never dropped.
- **Signal:** the first accepted trade never crosses. An expired arm starts no cooldown; a skip does. After a cooldown, a new low is needed; a low that arrived during the cooldown does not count.
- **Guard order:** mode allows entries (`MODE_NOT_LIVE`) → `RISK_HALTED` → `NEEDS_RESUME` → `NO_VALID_BASELINE` → `DATA_HALT` → one intent/position per contract → `ENTRY_LIMIT_REACHED` → fresh book → `NO_ASK` → ask ≤ 80¢ → qty ≥ 1 → qualifying depth ≥ qty. The first failure is the skip reason, and a skip starts a cooldown.
- **Sizing:** uses 81¢ per contract (80¢ cap + 1¢ fee) against every limit: 1% of D, free cash, spend remaining (D − gross spend − reservations), total and per-game exposure, 20 slots, and YES asks ≤ 80¢. The trace names the limit that set the quantity.
- **Exposure:** remaining entry cost and fees plus unresolved reservations, measured at cost. The per-game cap adds up all tickers sharing a `gameId`.
- **Fills and outcomes:**
  - Each buy fill moves cash, gross spend and the reservation by the same debit, so cash is never debited twice.
  - TERMINAL reporting more fills than received keeps 81¢ per missing contract reserved (`AWAITING_FILLS`).
  - TERMINAL reporting fewer keeps the applied fills and traces `TERMINAL_FILL_MISMATCH`.
  - Outcomes after TERMINAL are ignored.
- **Persistence:** `submit()` calls `beforeSend(state)` after the order and reservation exist and before the adapter sends, so replay and tests save first (write-ahead). Saves are atomic (temp file + rename). On load, `SENDING` becomes `UNKNOWN`, `needsResume` is set, and `recover()` resets arming.
- **Exits:**
  - The stop is evaluated in every mode (a latch is state, not a write), but sells are sent only in LIVE and EXIT_ONLY.
  - An empty fresh book counts as 0 and triggers; stale data never does.
  - One sell is active at a time. An UNKNOWN sell blocks further sells.
  - The first blocked or uncertain attempt traces `EXIT_ALERT`, then `EXIT_URGENT` once after 30 s, once per exit.
- **Sells:** cash goes up by proceeds − fee. Cost is removed at the floored average per contract. Sales never change gross spend, the buy count or D. Flat → the latch clears and a 60 s cooldown starts.
- **Valuation:** a supplied L is valid for 2 s and only until the next fill. When flat, L = 0 is exact. Otherwise new entries stop at `DATA_HALT` and the loss is not computed.
- **New state starts in OFF.**

## Departures (where a document overrode our earlier spec)

- **The midnight baseline (Scenario 1).** Step 8 let a later valuation set E0. Scenario 1 says "do not invent a later baseline", so a day without a valid midnight baseline now blocks entries all day.
- **D at midnight (Scenario 1).** It was cash; it is now cash − active buy reservations.
- **Fill dating (Scenario 1).** A late fill was booked to the current day; it now goes to its execution day's ledger, and the buy count to the earliest fill date.
- **L when missing (Scenario 1).** It counted as 0; it is now `DATA_HALT` while holding.
- **START/RESUME while halted (Scenario 1).** START went to EXIT_ONLY; both now fail with a reason. Pause in OFF/STOPPING/DEMO is rejected, not an accepted no-op.
- **The loss halt changes only LIVE (brief).** Our spec said "mode → EXIT_ONLY". The brief says OFF/DEMO/STOPPING must not gain write permissions.
- **EXIT_ONLY cancels pending buys (brief).** "cancels/reconciles pending buys": one CANCEL per open buy.
- **Two pages combined for the design notes (brief).** They point to this README for the full comparison table.

## Modes

The policy is data in `src/modes.ts`.

| Mode | New entries | Exit stop evaluated | Sells | Cancels | Fills/outcomes applied |
| --- | --- | --- | --- | --- | --- |
| LIVE | yes | yes | yes | yes | yes |
| EXIT_ONLY | no | yes | yes | open buys, on entry | yes |
| OFF | no | yes (state only) | no | no | yes |
| DEMO | no | yes (state only) | no | no | yes |
| STOPPING | no | yes (state only) | no | all open orders, on entry | yes |

| Action | LIVE | EXIT_ONLY | OFF | DEMO | STOPPING |
| --- | --- | --- | --- | --- | --- |
| PAUSE | → EXIT_ONLY | no-op | rejected | rejected | rejected |
| START | rejected | rejected | → LIVE | → LIVE | rejected |
| STOP | → STOPPING | → STOPPING | rejected | rejected | unchanged |
| RESUME | unchanged | → LIVE | unchanged | unchanged | unchanged |
| DEMO | → DEMO if flat | → DEMO if flat | → DEMO if flat | unchanged | rejected |
| CLEAR_RISK_HALT | no mode change (see below) | | | | |

- **Rejections:** START and RESUME fail while halted. A rejection is traced (`MODE_TRANSITION_REJECTED`) and never throws, and the mode stays as it was.
- **STOPPING → OFF** happens automatically, only once every order is terminal and all reported fills are applied.
- **Loss halt:** when loss ≥ 5% of E0 (equality halts), `riskHalted` latches. LIVE becomes EXIT_ONLY; other modes are unchanged. Nothing is sold because of the halt.
- **Clearing the halt:** on the same local day nothing clears it. On a later day, `CLEAR_RISK_HALT` succeeds only with all of these:
  - a valid baseline;
  - no unresolved or UNKNOWN orders;
  - a verified loss below the threshold;
  - exposure within all caps.

  The incident stays in the trace, and RESUME is then needed for LIVE.

## Concurrency

`submit()` is the admission boundary, with two layers of protection:
1. **No `await` between check and reserve.** The guards, sizing, reservation and order record are synchronous, so the reservation exists before anything awaits.
2. **A serial queue.** The next event starts only after the previous one has fully finished, including its send.

Node runs one piece of JavaScript at a time, so races happen only at an `await` ("check → await → write").

**Lock experiment.** At 99 filled buys, two crossings were submitted concurrently through an adapter that awaits:

| Variant | Result |
| --- | --- |
| Real code | 1 BUY; the other gets `ENTRY_LIMIT_REACHED` |
| Lock removed | Still 1 BUY (reservation before the await); only the ordering assertion failed |
| Reservation after the send, lock kept | 1 BUY: the lock covered for the bug |
| Reservation after the send, no lock | **2 BUYs**: a 101st buy |

## Day rollover

- **Which day an event belongs to:** the local date of **event time** (fills use execution time), in `timezone` (IANA, default `UTC` as the brief says; computed with `Intl`). Event times after the engine clock are capped, so a future-dated report cannot open the next day early. 00:00:00.000 belongs to the new day.
- **Opening a day:** the old ledger goes to `pastDays`, then:
  - **D = cash − active buy reservations** (frozen for the day);
  - **E0 = cash + L** from a valid midnight valuation (L = 0 when flat);
  - the buy count, gross spend and F reset;
  - arming resets.
- **No valid baseline:** `NO_VALID_BASELINE` blocks entries all day. Exits continue.
- **What carries over:** reservations, provisional entry slots, UNKNOWN orders, positions, latches, cooldowns and the halt. Subtracting reservations from D and also counting them in the turnover guard is deliberate in Scenario 1.
- **Dated ledger:** each fill's debit goes to its execution day; a late report corrects that day (`LATE_FILL_DATED`). The buy count goes on the earliest fill date (`BUY_COUNT_REDATED` if an earlier fill arrives later). An unknown first-fill date holds one provisional slot:
  - a prior-day first fill removes it and counts on the prior day;
  - a current-day first fill converts it;
  - a zero fill releases it.

## Brief vs Scenario 1

**Rule:** where the brief states a rule it wins; where it is silent, Scenario 1 wins over our earlier assumptions. Design note A lists Scenario 1's own numerical contradictions.

| Topic | Brief | Scenario 1 | Followed |
| --- | --- | --- | --- |
| Dollar figures | Page 2: $5, $25, $100, $10 | $10, $50, $200, $20 (fit $1,000, not its stated $500) | **Brief**; Scenario 1 tests scaled ½ |
| Development fee | Not compensation terms | $500 vs $620; M1 $450 vs $250; "two $250" | Note A only |
| Day boundary | "local day UTC" | Owner timezone | **Brief** default `UTC`, configurable |
| Opening D | "Frozen daily" | Cash − active buy reservations | **Scenario 1** |
| Turnover guard | Named, no value | Gross debits + reservations ≤ D | **Scenario 1** |
| Fill dating and count | Count once | Execution date; earliest fill date; provisional slot | **Scenario 1** |
| Midnight baseline | Explain why missing blocks | Block the day; no later baseline | **Scenario 1** |
| Valuation L | Fixtures may supply L | Missing or stale → DATA_HALT, never 0 | Fixture L + **DATA_HALT** |
| Loss-halt reset | Lists what can't clear it | Next-day owner re-enable with conditions | **Scenario 1** |
| START/RESUME while halted | Silent | Same-day resume fails | **Scenario 1** |
| Pause in OFF/STOPPING | "leaves unchanged" | Reject, unchanged | **Both** |
| Pause in DEMO | Cannot activate production | Unavailable | Rejected |
| Arming resets | Silent | Restart, pause, rollover, stale data | **Scenario 1** |
| Switch to DEMO | Separate ledger | Rejected with live exposure | **Scenario 1** (no demo ledger built) |
| Exit alerts | Silent | Alert, urgent after 30 s | **Scenario 1** (trace only) |
| Sell API backoff | Silent | 2/4/8/16/30 s | Not built (no API errors in the mock) |
| Fees | 1¢ per contract per side | Exchange schedule | **Brief** |
| Panel controls, email, ownership review, fencing, settlement | No buttons required; no email service | Required for Milestone 2 | **Brief**: out of scope; see note B |

## Replay and fixtures

The runner drives the real engine through `submit()`, with a write-ahead save to `<out>/state.json`. It sets the clock from each step's `at` (never the wall clock), so output is byte-identical across runs (tested). Outputs:
- **`snapshot.json`:** what the panel reads. It contains:
  - mode, flags and entry blockers;
  - a day summary: timezone, D, E0, baseline, limits, cash, reservations, F, L, DATA_HALT, loss, buys out of 100, spend, exposure and slots;
  - the earlier days' ledgers;
  - per-ticker positions with B_entry and the current B(q), the exit state, P&L, the signal and open orders;
  - the full state and the full trace.
- **`trace.jsonl`:** one audit record per line (`n`, `at`, `decision`, `reason`, `eventId`, `ticker`, `command`, `values`).

**PowerShell note:** PowerShell drops npm's `--`, so give the output folder as a plain second argument.

**Fixture format.** `{ name, description?, config?: { localDay, timezone, openingCashDCents, openingEquityE0Cents, cashCents, mode }, steps: [...] }`. Every step has `at` (ISO or ms) and an optional `note`. IDs and sequence numbers are generated when omitted, and order IDs are `order-1`, `order-2`, … in send order. Step types:

| Step `type` | Fields |
| --- | --- |
| `TRADE` | `ticker`, `gameId`, `priceCents` |
| `BOOK` | `ticker`, `yesBids`, `noBids` (`[[price, qty], …]`) |
| `FILL` | `orderId`, `side`, `qty`, `priceCents`, optional `feeCents`, `fillId`, `executedAt` |
| `TERMINAL` | `orderId`, `filledQty` |
| `UNKNOWN`, `ACCEPTED` | `orderId` |
| `EXTERNAL_FLOW` | `amountCents` |
| `VALUATION` | `liquidationValueCents` |
| `START`, `PAUSE`, `RESUME`, `STOP`, `DEMO`, `CLEAR_RISK_HALT` | optional `actor` |
| `SCRIPT` | `ticker`, `respond`: the mock's answer to the next order on that ticker |
| `RESTART` | Save, discard the engine, load and recover |

**The two fixtures:**
- **`demo-day.json`:** a whole day in order:
  - a low, a crossing and a partial buy, then a valuation;
  - a latched exit with a partial sell and a 2 s retry, then flat and a cooldown;
  - an `ASK_ABOVE_CAP` skip;
  - an UNKNOWN buy, Pause with a cancel, a restart, reconciliation with a duplicate fill, and Resume;
  - a rollover with a valid baseline, then a `DATA_HALT` skip until a fresh valuation allows day 2's buy.
- **`loss-halt.json`:** the T6 numbers, ending halted, with RESUME and a same-day `CLEAR_RISK_HALT` both refused.

## Panel

`panel/` is React + Vite + TypeScript with no UI library. It is read-only; the START/PAUSE/RESUME/STOP buttons are shown disabled, because the brief requires none. It loads `panel/public/snapshot.json` (a demo-day copy is committed); **Load snapshot…** opens any other file. Types are imported type-only from `src/`, so no engine code is bundled. What it shows:
- **Status bar:** mode, halt, needs-resume, day, last event time and entry-block reasons.
- **Day card:**
  - D, E0 (flagged when there's no valid baseline), the 1% limit;
  - cash, reservations, free cash, F, and L (flagged `DATA_HALT`);
  - slots out of 20 and exposure;
  - loss against the threshold;
  - buys out of 100 (plus pending);
  - gross spend against D.
- **Positions:** qty, cost, the B_entry(q) stop reference, B(q) now, the latch, the active sell and P&L.
- **Orders:** UNKNOWN orders are highlighted, cancels noted, and the reservation left is shown.
- **Trace:** can be filtered by category, ticker and text.

Money is shown in dollars, as formatting only.

## Time spent

Output of `npm run time` (Claude Code hook timestamps in `TIME_LOG.jsonl`):

```
Time report
===========
Claude time:  1h 36m
Session time: 3h 12m across 4 session(s)
Span:         2026-11-30 14:25 → 2026-12-02 17:44
(1 stop event(s) had no matching prompt)

#  Start             End               Duration  Events
-  ----------------  ----------------  --------  ------
1  2026-11-30 14:25  2026-11-30 16:45  2h 20m    21    
2  2026-11-30 19:43  2026-11-30 19:48  5m 20s    2     
3  2026-12-02 09:20  2026-12-02 10:04  43m 47s   2     
4  2026-12-02 17:40  2026-12-02 17:44  3m 26s    2
```

Plus about 1 h outside the assistant: reading the brief and Scenario 1, planning, and reviewing each step's results.

The report was taken during this final step. The step's own time, about 30 min, is only written to `TIME_LOG.jsonl` when its turn ends, so it is not in the figures above.

**Total: about 4 h 40 min** (about 3 h 40 min with the assistant, plus about 1 h outside it). That is over the 4-hour target and within the 6-hour hard stop. The time over the target went into recovery and persistence, the day rollover, and aligning with Scenario 1, which arrived on 1 Dec after the core build.

## Known limitations

- **L is supplied, not computed.** A fixture valuation stands in for depth-based valuation (design note B).
- **E0 is not restated after a late prior-day fill.** Yesterday's ledger is corrected, but today's frozen E0 is not.
- **No sell backoff.** The mock has no API errors.
- **Alerts are event-driven.** There is no timer, email or in-app notification.
- **No demo ledger.** DEMO only guarantees no production writes.
- **`needsResume` after a restart while halted** stays set until the halt is cleared on a later day. It blocks only entries, which the halt blocks anyway.
- **No protective-only START while halted.**
- **Out of scope** (design note B): a real exchange adapter, a durable WAL store, worker fencing, ownership review and manual-trade quarantine, market close and settlement, operator authentication and audit, and working panel controls.
- **The time report** splits sessions at gaps over 20 minutes and counts only time recorded by the hooks.

## AI and library disclosure

- **AI:** built with an AI coding assistant (Claude Code) under my direction. I wrote the step-by-step specifications, reviewed every result, checked them against the brief and Scenario 1, and verified that tests fail when rules are deliberately broken (see the checklist). The assistant wrote most of the code, tests and documentation drafts.
- **Runtime libraries:** none. The engine uses only Node.js built-ins.
- **Dev libraries** (`package.json`): `typescript` 7.0.2 (types), `vitest` 5.1.2 (tests), `tsx` 4.23.15 (runs the TypeScript replay without a build), `@types/node` 26.6.11.
- **Panel** (`panel/package.json`): `react` and `react-dom` 19.3.1 (UI), `vite` 8.4.0 and `@vitejs/plugin-react` 6.3.0 (dev server and build), `typescript` 7.0.2, `@types/react` 19.3.3, `@types/react-dom` 19.3.0.
