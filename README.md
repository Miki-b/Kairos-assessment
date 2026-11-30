# Kairos – safe trading simulation (candidate assessment)

A local, event-driven strategy engine with a scripted mock exchange, deterministic fixtures, a replay
runner and a small read-only React/Vite status panel. **Simulation only:** no exchange connection,
credentials, real or demo trading. "LIVE" is just a simulated mode name.

> Status: work in progress. Only setup, types, config and book helpers exist so far.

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
- *(more to come)*

## T1–T6 checklist

| Group | Status | Notes |
| --- | --- | --- |
| T1 Signal lifecycle and consumed skips | Not started | |
| T2 Fee-inclusive sizing and selling depth | Not started | Book helpers done (`test/book.test.ts`) |
| T3 Fixed, latched exits | Not started | |
| T4 Quota, exposure and concurrent requests | Not started | |
| T5 Unknown outcomes and restart | Not started | |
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
