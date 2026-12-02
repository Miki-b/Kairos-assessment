# Design note B: rollover and production readiness

## 1. An IOC order across UTC midnight

The brief's case: an IOC buy with a **$5.00** maximum, from **$500.00** of allocated cash. A **$2.00** fee-inclusive fill is verified at 23:59:59.800, leaving **$3.00** reserved. The **$3.00** remainder executes at 00:00:00.300 but is received later. Rules (Scenario 1, section 3): D at midnight = cash − active buy reservations, frozen for the day; debits are dated by each fill's *execution* time; the buy count goes on the order's earliest fill date.

| Time (UTC) | Event | Cash C | Reservation | Day 1 debits / buys | Day 2 debits / buys |
| --- | --- | --- | --- | --- | --- |
| 23:59:59.500 | IOC sent; $5.00 reserved, 1 entry slot held | 500.00 | 5.00 | 0 / 0 | — |
| 23:59:59.800 | $2.00 fill verified | 498.00 | 3.00 | **2.00 / 1** | — |
| 00:00:00.000 | Rollover. **D = 498.00 − 3.00 = $495.00**, so the 1% limit is **$4.95**. E0 = C + L from a valid midnight valuation. The $3.00 carries over, but there is no day-2 slot (the order already counted on day 1). | 498.00 | 3.00 | closed: 2.00 / 1 | 0 / 0 |
| **Branch A:** received later | $3.00 fill dated 00:00:00.300 | 495.00 | 0 | 2.00 / 1 | **3.00 / 0** (not a first fill) |
| **Branch B:** instead | TERMINAL; the remainder is cancelled, and $3.00 is released | 498.00 | 0 | 2.00 / 1 | **0 / 0** |

In both branches **D stays $495.00** and the maximum new buy stays $4.95. Branch A loads day 2's turnover guard with $3.00, not $3.00 fill + $3.00 old reservation. Replayed reports change nothing.

**Unknown first-fill attribution.** Suppose the $2.00 fill is only reported after midnight. At midnight, C is still $500.00 and $5.00 is reserved, so D = $495.00, the same as before. Because the first-fill date is unknown, the order holds **one provisional day-2 entry slot**:
- **The report shows a day-1 execution:** the slot is removed and the buy counts on day 1. Day 1's ledger is corrected (`LATE_FILL_DATED`).
- **The first fill executed on day 2:** the slot becomes day 2's count.
- **Confirmed zero fill:** the slot is released with no count.

Until one of these happens, the reservation and the slot stay held. A first fill executed earlier than one already applied moves the count (`BUY_COUNT_REDATED`).

**Why a missing midnight baseline blocks the day.** E0 (cash + L at midnight) is the reference for the whole day's 5% loss limit and caps. If positions are held and no valid valuation exists at midnight, any E0 would be invented:
- **too low**, and later real losses look like gains;
- **too high**, and the day halts on a loss that isn't real.

So new entries are blocked for that day (`NO_VALID_BASELINE`), and no later valuation sets the baseline. Exits and reconciliation continue. With nothing held, L = 0 is exact, and no valuation is needed.

**Tests**, using whole-contract amounts ($4.86 maximum, $1.62 first fill, $3.24 remainder):
- scenario1.test.ts: "Branch A/B (known receipt)", "Branch A/B (delayed receipt)", and the five rollover entry-slot tests;
- day-rollover.test.ts: "…no valid midnight valuation: NO_VALID_BASELINE for the whole day…".

## 2. What the mock does not prove

- **Exchange:** a real adapter with authentication, the exchange's price grid and fees, and IOC semantics. After a timeout or restart it must reconcile `client_order_id`s by querying orders, fills and positions. API budgets and the 2/4/8/16/30 s backoff are also missing.
- **Storage:** a durable store with WAL and fsync, instead of one JSON file.
- **Valuation:** a live depth-based feed for L (here it is fixture-supplied), and exchange time vs receive time with clock synchronisation.
- **Operations:**
  - a single worker with a lease and fencing at the dispatch boundary;
  - ownership review for manual trades;
  - operator authentication, an audit trail and working controls;
  - monitoring and email alerts (halt, UNKNOWN age, stale data, EXIT_URGENT);
  - market close and settlement;
  - backtesting.

**Separation from the browser and verification before LIVE.** The engine belongs in the backend worker, the only process that holds credentials and sends orders. The browser stays a read-only client of an authenticated status API, and any control is an audited operator action into the same serial admission queue. Verify in this order:
1. this replay suite and fault injection;
2. the exchange demo environment with the real adapter (IOC buys and sells, cancels, reconciliation, restart);
3. authorised read-only production checks;
4. a capability checklist marked PASS, BLOCKED or UNVERIFIED;
5. separate owner enablement of LIVE with a small allocation.
