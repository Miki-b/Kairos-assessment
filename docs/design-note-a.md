# Design note A: requirement review

Sources: the assessment brief ("brief") and Scenario 1 (received 1 Dec, after the core build).

## 1. Numerical contradictions in Scenario 1

Scenario 1 states $500 of capital, but every dollar example is computed on a $1,000 base.

| Scenario 1 says | Correct at $500 |
| --- | --- |
| "With D = $500, each newly submitted buy may debit at most $10" | 1% × $500 = **$5** |
| "5% of … E0; $50 when E0 is $500" | **$25** |
| "20% of E0; $200 at E0 = $500" and "2% of E0; $20" | **$100** and **$10** |
| Risk test: "E0 = $500, C = $800 and net L = $151 produce $49 loss" | 800 + 151 − 500 = **+$451**, so no loss. It only works with E0 = $1,000 (1,000 − 951 = $49, against a $50 threshold). |
| Exposure test: "$190 owned plus a $10 reservation" at a "$200 total cap" | The cap is $100 |
| Midnight test: a $10 order, C $996, D $990, a $9.90 maximum | The order maximum is $5 |

Fees and milestones also conflict:
- **Total:** "$500 total" vs M1 $450 + M2 $170 = $620 ("Total development payment is $620").
- **M1:** "Pay $250" vs the $450 header.
- **M2:** "two $250 milestones" vs $170.
- **Format:** "This Word file is authoritative", but it arrived as a PDF.

**Resolution:** the brief's page-2 profile ($5 / $25 / $100 / $10). Scenario 1's tests are reproduced scaled by ½, and each test name says so.

## 2. Brief vs Scenario 1

**Rule:** where the brief states a rule, it wins. Where it is silent, Scenario 1 wins over our own earlier assumptions. All 18 decisions are in the README section "Brief vs Scenario 1".
- **The brief kept:** the dollar figures, the UTC default day, the 1¢ mock fee, a read-only panel, and no email.
- **Scenario 1 added:**
  - D = cash − reservations, and the turnover guard;
  - fills dated by execution time, and the buy count on the earliest fill date;
  - no invented later baseline;
  - DATA_HALT instead of L = 0;
  - arming resets;
  - a next-day `CLEAR_RISK_HALT`;
  - rejecting a DEMO switch while live exposure exists;
  - exit alerts.

## 3. Questions for the owner (our default)

1. **Fees:** 1¢ per contract per side, a mock rule. The real schedule must be checked.
2. **Timezone:** UTC, until the owner configures one.
3. **L source:** supplied values, valid for 2 s and only until the next fill. Should it come from live depth instead?
4. **Manual trades and ownership review:** out of scope here.
5. **Price grid:** 1¢ with a 1¢ minimum. Are there per-market grids?
6. **Exit API errors:** the 2/4/8/16/30 s backoff is not built, because the mock has no API errors.
7. **CLEAR_RISK_HALT:** who may issue it, and how is it audited?

## 4. Numbers reproduced by tests

- **$5 → 6 contracts, $4.86 reserved, B_entry $4.74:** t2-sizing "D=$500, free cash $500, book YES 79x10 / NO 20x10 -> qty 6…".
- **Loss $25.00 halts, $24.00 doesn't, a $100 deposit doesn't hide it:** t6-modes "E0 500, F 0, C 400, L 75…", "L 76…", "a $100 external allocation…".
- **Exposure $100.00 allowed, $100.01 not; per-game $10 across two tickers:** scenario1 "exposure boundary test (scaled 1/2)"; t4-quota "total cap 10,000…", "per-game cap 1,000 aggregates two other tickers…".
- **99 + 1 pending = 100, no 101st buy:** t4-quota "99 filled buys + two concurrent different-contract crossings…".
- **Scaled Scenario 1 risk and midnight tests:** scenario1 "risk arithmetic test (scaled 1/2)", "Branch A/B (known / delayed receipt)".
