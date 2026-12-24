# Superduperbot — Claude Session Context

## What this project is
A crypto futures paper-trading bot running on OKX perpetual swaps. It detects market regime (bull/bear/sideways), scores trade candidates using technical indicators, gets Claude AI approval for higher-conviction entries, and manages exits via graduated stop-loss/take-profit logic.

---

## Railway Services Architecture

There are 6 services in the `patient-analysis` Railway project (`production` environment):

| Service | Type | Schedule | Command | Purpose |
|---|---|---|---|---|
| **Superduperbot** | Always-on server | Every 15 min (internal) | `npm start` → `node server.js` | Main bot: full regime refresh, scoring, Claude approval, exits |
| **superduperbot-runner** | Cron | Every 5 min | `npm run task:fast-scan` | FULL bot run, same code as the main server (the "fast-scan" name is historical). In practice the main engine: label, news, exits, ~3 of 4 scans, Claude, opens and closes |
| **superduperbot-weekly** | Cron | Sundays 08:00 UTC | `npm run task:weekly-review` | Weekly performance report to Telegram |
| **superduperbot-trade-a...** | Cron | Sundays 08:00 UTC | `node task-runner.js trade-analysis` | Trade breakdown report (setup/approval/signal stats) |
| **superduperbot-premarket** | Cron | Daily | `npm run task:premarket` | **DISABLED in code** — premarket case is a no-op in task-runner.js |
| ~~**apply-seed-job**~~ | One-off | Manual | `node backtest.js --seed-safe` | **DELETED** — was seeding regime/signal stats from backtest. Recreate a one-off (point config at a dedicated `railway-*.json`) if seeding/pruning/analysis is needed. |

**Important:** `superduperbot-premarket` still fires on schedule but does nothing — the `premarket` case in `task-runner.js` is commented out. Consider removing this service.

**Railway config-as-code (June 2026):** The root `railway.json` hardcodes `startCommand: "npm start"`, and every service that deploys from this repo inherits it — which silently overrides each service's dashboard start command. This is why the runner kept launching the full server. The fix is a **separate `railway-runner.json`** (runs `npm run task:fast-scan`, no `/health` healthcheck since it's a cron worker, not a web server). The runner service must point its config-file path at `railway-runner.json` in Railway Settings → Config-as-code. The main **Superduperbot** server keeps using `railway.json` (`npm start`). Do NOT change the `startCommand` value in the shared `railway.json` — it would break the main server.

### ONE strategy, TWO clocks (the user's standing rule)
**Every strategy change must work for both bots together, each on its own timeframe.** They are one bot run from
two services: same code, same account, same rules.
- **Same run in both**, main every 15 min, runner every 5: exits and waiting orders → label + news if older than
  14 min (whoever comes first; the other uses it) → scan the next 60 coins → Claude → save. Together every coin is
  scanned about every 20 min; the main bot alone would need over an hour.
- Never add a "runner only" / "main only" rule. A fast mode without Claude existed until Dec 2026 but was never
  active (its flag was set after `runner.js` had read it); it was removed. Making it real would have dropped Claude
  from ~75% of scans.
- Anything done "once per hour/candle" must remember it in the shared state (see `pos.checkedBar`), or both do it.
- `bot/service-sync.js` compares the Railway variables of the two services and sends one Telegram if they differ for
  30 min. Add new rule switches to its `RULES` list.
- To judge live behaviour read BOTH services' logs; `=== BOT RUN === … (main|runner)` says which is which.
- **Postgres advisory lock** (`withBotLock` in `db.js`, waits up to 45s) stops them running at the same moment.
- **Symbol rotation** — both services share `state.scanBatchOffset` (persisted in Postgres). Each run advances the offset by `maxSymbolsPerRun` (60 in sideways, 50 otherwise). They naturally interleave: main bot scans 0-60, runner picks up at 60-120, etc. — full ~250-symbol universe covered in ~10 min combined.

---

## Key Files

```
server.js              — Express server, internal 15-min scheduler, /health /pnl /run endpoints
task-runner.js         — CLI entry point for all cron jobs (fast-scan = full bot run, weekly-review, etc.)
bot/
  runner.js            — Core bot logic: checkAllExits → phaseRegimeAndExits → phaseScan
  deps.js              — Dependency injection wiring; wraps runBot with withBotLock
  claude.js            — Anthropic API calls; budget tracking; CLAUDE_LIMIT_FALLBACK detection
  config.js            — All constants: CLAUDE_MODEL, MONTHLY_BUDGET_USD, thresholds, signal weights, REGIME_SIGNAL_MULTIPLIERS
  exits.js             — closePosition, partial closes, cooldown registration
  cooldown.js          — Post-TP cooldown (4h); overbought-SL cooldown (6h); same-run SL block
  indicators.js        — Pure indicator functions: atrPercentile, weeklyPivots, volumeDelta, anchoredVWAP
  scoring.js           — scoreSymbol, signal detection, autoApproveSignal, confirm15mBullTrend
  reports.js           — sendDailyReport (unused), sendWeeklyReview, premarketScan, sendTradeAnalysis
  adaptation.js        — Dynamic signal weight updates (time-decayed), regime stats tracking
  execution.js         — Position sizing, the one cheaper buy (checkDCA)
  after-close.js       — Follows closed trades for 48h: exit too early or right?
  telegram.js          — sendTelegram, notifyTrade (OPEN/CLOSE/PARTIAL/DCA)
  risk-gates.js        — Daily loss limit (4%), min R:R gate, mid-run drawdown halt (4%)
  runner-utils.js      — Pure helpers: buildRegimeConsensus, checkMidRunDrawdown, routeToApprovalLists, applySyncFilters, applyBullTrend15m, etc.
db.js                  — Postgres pool, withTransaction, withBotLock (advisory lock)
state-store.js         — loadState / saveState; atomic trade + blob writes
trade-store.js         — Separate trades table (loadRecentTrades, insertTrade)
prune-trades.js        — Diagnostic/maintenance: per-day breakdown + scoped transactional delete of contaminated trades (dry-run by default)
analyze-trades.js      — Diagnostic: post-fix breakdown by setup/regime/approval/direction/exit-reason/score, per-signal lift overall + per-regime, daily equity curve
railway.json           — Shared Railway config (npm start) — used by main server
railway-runner.json    — Runner-only Railway config (npm run task:fast-scan)
railway-prune.json     — One-off config for prune-trades.js (node prune-trades.js, no healthcheck)
railway-analyze.json   — One-off config for analyze-trades.js (node analyze-trades.js, no healthcheck)
```

**Diagnostic one-offs (`prune-trades.js`, `analyze-trades.js`):** run via a Railway one-off
service that **must** point its config-as-code path at `railway-prune.json` / `railway-analyze.json`
— otherwise the root `railway.json` `npm start` override launches a full bot instance instead of
the script (this actually happened — a third bot ran on shared state). Give the service
`DATABASE_URL` (reference `${{Postgres.DATABASE_URL}}`). Both accept env-var args so the window
can be set without editing the start command: `PRUNE_FROM`/`PRUNE_TO`/`PRUNE_APPLY` and
`ANALYZE_FROM`(`=all`)/`ANALYZE_TO`/`ANALYZE_MIN_SIGNAL`. (The old `apply-seed-job` service was deleted.)

---

## Telegram Notifications (`bot/telegram.js` → `notifyTrade`)

Every position event pushes a Telegram message. Action types:
- **OPEN** — new entry (direction, entry, SL, TP, score, reasons)
- **CLOSE** — full exit (exit price, reason, PnL)
- **PARTIAL** — TP1/TP2 partial close (% closed, exit price, PnL)
- **DCA** — the one cheaper buy in a losing trade (amount, fill price, new avg, margin, SL)

---

## State Management

All bot state lives in a single JSONB blob in Postgres (`bot_state` table, key `bot_state_v1`). Every `saveState` call rewrites the entire blob. Trades are also written to a separate `trades` table atomically in the same transaction.

**Key state fields:**
- `positions` — open positions map (symbol → position object)
- `trades` — last 500 closed trades (loaded from trades table on startup)
- `cash` — available paper cash
- `lastRegime` — cached regime (label, hmmLabel, piCycle, markovProb, refreshedAt)
- `cooldowns` — post-TP and overbought-SL cooldown expiries per symbol
- `_pendingTrades` — trades closed this run, flushed atomically on saveState
- `tokenUsage` — Anthropic API token counts for budget tracking
- `regimeStats` / `signalStats` — adaptive threshold inputs

---

## Claude API Configuration

- **Model:** `claude-sonnet-4-6` (set in `bot/config.js` → `CLAUDE_MODEL`)
- **Budget:** $40/month soft cap (`MONTHLY_BUDGET_USD`); hard stop at $38 (`checkBudget` in `claude.js`)
- **Fallback:** `CLAUDE_LIMIT_FALLBACK` — thrown when Anthropic returns a spend-limit error; bot falls back to auto-approval mode (score ≥ 5 threshold)
- **Error detection:** Only actual spend-limit messages trigger fallback. Other API errors (400, model errors, etc.) now log the full error text as `[CLAUDE] API error 400: ...` instead of silently falling back — check Railway logs if Claude stops working
- **Outage alerts (Dec 2026, `bot/claude-alerts.js`):** every Claude call goes through `withAlerts` in `claude.js`. Out of credit, spend limit or a refused key → Telegram at once; other errors after 3 in a row; reminder every 12h; a ✅ message on recovery. The bot's own 90% budget guardrail alerts once a month. Tracked in `state.claudeAlert` / `state.claudeBudgetAlertMonth`. Alerts only fire when the bot actually calls Claude, i.e. when a candidate qualifies.
- **JSON output:** `callClaudeBudgeted` steers JSON-only output via the **system prompt** (not an assistant-message prefill — newer models reject prefill) and parses defensively with `extractJsonObject` (strips ```json fences / prose, extracts outermost `{...}`, returns `"{}"` on failure).

**RESOLVED (June 2026) — the Claude approval outage:** Spend was stuck at $0.09 because **every** batch-approval call was 400ing. Root cause: `callClaudeBudgeted` forced JSON via an assistant-message prefill (`{ role: "assistant", content: "{" }`); the model rejects it — *"This model does not support assistant message prefill. The conversation must end with a user message."* So the bot silently fell back to auto-approving any score≥5 entry with **no AI gate** — exactly the marginal bear shorts that kept getting stopped out. Fixed by removing the prefill (`bot/claude.js`). After deploy, confirm: `[CLAUDE BATCH]` succeeds (no 400), and Claude spend ticks up from $0.09.

---

## Strategy Tuning (June 2026 — "strategy hardening" pass)

Six deliberate changes to improve edge. Each was sanity-checked; watch scan logs
after deploy to confirm they fire at sane rates.

1. **Signal weight de-bias** (`config.js`) — `liquidity-bear` 0.0→0.5, `OBV-bear-div` 0.0→0.3 to cut structural long bias. **`trap-vol-bear` deliberately left at 0.0** — `adaptation.js` force-disables it every run, so changing it is a no-op.
2. **DCA confirmation** (`execution.js` → `checkDCA`) — loss-scaled: requires **4/5** confirmations normally, **5/5** once >2 ATR underwater. Plus a hard veto: never average in when both MACD momentum AND VWAP value oppose the position. Log tells: `(X/4 confirmations, loss Y.Y ATR)` and `Vetoed: core trend (MACD+VWAP) against position`.
3. **Explicit TP3 target** (`exits.js` → `checkGraduatedExit`) — final 40% books at **5.5× ATR** (`tp3-target`) instead of trailing out for minimal gain. Structured `pos.tp` takes precedence when nearer; trailing SL still updates every call as the floor. Legacy in-flight positions without `tp3.price` gracefully fall back to trailing.
4. **Mean-reversion concurrency cap** (`runner.js` → `phaseScan`) — max **2** concurrent MR positions (open + this run's picks). Excess rejected with `mr-concurrency-cap`.
5. **Correlation cluster gate** (`scoring.js` → `checkCorrelationExposure`) — max **2** same-direction positions per cluster (majors/L1/L2/memes/AI/DeFi). Additive to the existing 7-per-side and 60%-exposure caps. Reason: `cluster <name> already has 2 longs/shorts`.
6. **Time-decayed adaptive learning** (`adaptation.js` → `buildSignalStats`/`updateDynamicWeights`) — exponential **10-day half-life** on each trade's contribution to WR/EV, so recent structure dominates stale history. **Raw sample counts** still gate the min-sample thresholds (count<20 skip, ≥25 disable), so thin recent data can't disable/boost a signal alone.

---

## MR Signal Hardening (June 2026)

Backtest analysis revealed three weak MR signals dragging mean-reversion WR below 30%:
`mr-at-support` (29% WR, +2.0 score), `mr-below-bb` (27% WR, +0.5), `mr-rsi-extreme-low` (26% WR, +2.0).

**Four improvements applied:**

1. **Bear-regime guard** — already enforced; MR cannot fire outside sideways (`scoring.js` → `applyMRGates` bails with `mr-not-sideways` for any non-sideways regime).
2. **Confirmation required** — enforced implicitly by the score threshold below: no single weak signal (max 2.0) can reach 5.0 alone. Genuine reversals need RSI extreme + Stoch + OBV divergence or volume exhaustion stacking.
3. **Minimum score raised 3.5 → 4.5** (`bot/entry-improvements.js` lines 312/349, both long and short branches). A single trigger like `mr-at-support` scores 2.0 — nowhere near 4.5. Two weak signals alone (`mr-at-support` + `mr-rsi-extreme-low` = 4.0) still don't qualify. The threshold aligns with the regime-adapted global entry threshold (also 4.5 in sideways), so MR setups are held to the same bar as every other setup type. Originally set to 5.0 but lowered after observing zero MR candidates in sideways — 5.0 was blocking legitimate medium-quality setups (RSI extreme + Stoch + volume exhaustion = 4.5).
4. **Position size capped at 0.70** — already set by `entry-improvements.js` (`positionSizeMultiplier: 0.70`). The execution.js fallback (used when the MR gate path isn't taken) was 0.85 — lowered to 0.70 to match (`bot/execution.js` line 145).

**Expected effect:** MR entry frequency drops significantly (only genuine multi-confirmation setups pass). Quality over quantity — fewer but higher-conviction entries.

### MR minimum stop-distance gate (June 2026 — the RLS lesson)

Live post-mortem (RLS-USDT-SWAP, 2026-06-19): an MR long opened @ $0.002400 and stopped out @ $0.002392 — a **−0.33% price move** (−$5.80, −1.3% on margin) in 3 hours. The bot's own sizing had already flagged it (`Kelly:-0.130 mult:0.50`, setup `ev=-6.52`) but only *halved* size rather than skipping. (The memory system then worked correctly — next day Claude *rejected* RLS re-entry citing the 0% WR / fee-dominated loss + journal flag.)

**Important — it was NOT a liquidity problem.** The first instinct was an illiquid-micro-cap / spread gate, but live OKX data killed that thesis: **RLS does $272M/24h**, while ATOM (the other, sensible MR entry that day) does only **$1.68M**. A quote-volume floor would have *blocked ATOM and let RLS through* — exactly backwards. RLS is a low-*priced* coin ($0.0024), not a low-*liquidity* one. The real cause: its 1h ATR was so compressed that the **2×ATR stop sat at only −0.33%**, inside ordinary noise.

**Why a stop-distance floor, not a wider stop, a Kelly hard-skip, or a volume gate:**
- *Wider stop* on a −EV name just turns small losses into bigger ones — skip the entry instead.
- *Negative-Kelly hard-skip* is too blunt: `computeKellySizing` (`stats.js`) is **setup-wide** (one number for all MR, currently negative from the edge-collapse) and clamped to `[0.5, 1.5]` — gating on it would block **essentially all** MR entries → back to the zero-trades problem. Kelly stays a *size* dial, which is its correct role.
- *Quote-volume gate* — rejected: the metric doesn't separate the bad trade (RLS, $272M) from the good one (ATOM, $1.68M).

**The gate** (`scoring.js` → `applyMRGates`, `MR_MIN_STOP_DISTANCE_PCT = 0.008` in `config.js`): *(Dec 2026: now uses `MR_SL_ATR_MULT` = 1.2, see the Sideways Overhaul section)* compute the projected MR stop distance `ATR_SL_MULT × atrPct` (mirrors the ATR-based stop the bot places — RLS = 2.0 × 0.165% = 0.33%); if it's below **0.8% of entry**, bail with `mr-stop-too-tight`. Liquidity-agnostic, so it catches RLS without touching ATOM. Non-MR setups are unaffected. (`atrPct` is already computed in `computeIndicatorContext` and destructured into `scoreFromData` — **no extra plumbing and no `state` mutation**, so the main bot and the fast-scan runner apply it identically.) Tunable: raise to demand more room (skips more compressed-tape MR), lower to allow tighter stops. **Watch after deploy:** `mr-stop-too-tight` rejections should appear for ultra-compressed coins in scan-null logs while normally-volatile MR setups still pass.

---

## Scoring Symmetry Audit (June 2026)

A directional-symmetry pass on `scoring.js` / `applyMRGates` identified four items. Three are **intentional by design** — do not "fix" them:

**A. `mr-funding-longs-crowded` penalty is asymmetric (INTENTIONAL)**
`if (signal === "long" && fr > 0.0003) { score *= 0.90; }` has no mirror for shorts (`fr < -0.0003`). This was deliberately added (commit `dbeb6c7`) as a bias-correction tool — the bot has a structural long bias, and positive funding with longs crowded is a genuine warning that a mean-reversion long is not yet ready. Negative funding crowding shorts is rarer and shorter-lived in practice. Do not add a symmetric short-side penalty.

**B. `mr-funding-bear-crowded` / `mr-funding-bull-crowded` naming looks backwards (INTENTIONAL)**
`fr < -0.0001` (shorts crowded/paying) is labeled `"mr-funding-bear-crowded"` but bonuses a long signal. The name describes *which side is crowded*, not *which side gets the bonus*. Logic is correct (contrarian tailwind). Renaming would break signal stats history keyed on these strings — leave it.

**C. `h4-misaligned` hard-blocks trend/breakout setups but only soft-penalises momentum (INTENTIONAL)**
Trend and breakout setups require H4 alignment (`return null`); momentum gets a 0.80 multiplier. Deliberate by setup type — trend/breakout are directional bets where H4 misalignment is a genuine disqualifier, not just a headwind.

**D. `trap-bear-confirm` has a post-score re-check gate; `trap-bull-confirm` does not (LEAVE AS-IS)**
After scoring, short liquidity-trap setups with `trap-bear-confirm` are re-validated against H4/VWAP/ADX/RSI and can be nulled. Long setups have no equivalent gate. However, `trap-bull-confirm` weight is 0.35 vs `trap-bear-confirm` at 2.0 — the bull signal barely moves score anyway, so adding a re-check gate would make an already-marginal signal even harder to fire. Low impact, leave alone.

**Sweep confirmation gate (`bot/sweep-confirmation.js`) — hard zero is correct**
When a `liquidity-trap` setup has no confirmed sweep (`isConfirmedSweep` returns false), `c.score = 0` zeros the entire score. This is intentional — the old liquidity-trap fired on generic trend signals with no sweep verification, causing 6-8 correlated small-loss trades per cycle. The hard zero is the right call.

---

## 15m MR Confirmation Improvements (June 2026)

`confirmMeanReversionEntry` gates MR entries with a 15m timeframe check after the 1h score passes. Original patterns (hammer, engulfing, 3-bar reversal) require visible candle structure — they don't fire in low-volatility flat sideways markets, blocking all MR entries even when the 1h signal is valid.

**Two additions to `check15mReversal` (`bot/entry-improvements.js`):**

1. **RSI divergence** — price makes lower low but 15m RSI makes higher low (bullish), or price makes higher high but RSI makes lower high (bearish). Confidence +2.0. Works in flat markets where price moves are small but momentum is shifting. Alone sufficient to set `confirmed = true` (threshold 1.5).

2. **StochRSI crossover as independent confirmation path** (`confirmMeanReversionEntry`) — the StochRSI was already computed and used as a score bonus (+0.5-1.0) but did not affect `confirmed`. Now a K-crosses-D in the right direction (crossUp for longs, crossDown for shorts) acts as an independent confirmation path alongside candle patterns. Enters at 0.65-0.80 size same as pattern-confirmed entries.

**What's still blocked:** entries where neither RSI divergence, candle patterns, nor StochRSI crossover confirms. The 5.5 score fallback (enter at half size with no 15m confirmation) is unchanged.

---

## Zero-Trades Unblock + Claude Recalibration Mode (June 2026)

The bot was opening **zero trades**. Investigation found two real blockers (plus a
non-issue) and one operational change:

1. **`zero-range-bar` hard bail killed all 15m MR confirmation** (`bot/entry-improvements.js` → `check15mReversal`). When the last 15m candle was a doji (`high === low`, common in flat sideways), the function returned early with `["zero-range-bar"]` — before any of the flat-market-friendly checks (RSI divergence, momentum divergence, exhaustion, volume reversal) could run. Since the only escape was `candidate.score >= 5.5` (nothing was hitting it), every MR candidate died at `mr-entry-gate:mr-15m-rejected(conf=0.0, patterns=zero-range-bar)`. **Fix:** replaced the hard `return` with a `skipWickPatterns` flag that suppresses ONLY the wick-ratio patterns (hammer/engulfing/shooting-star, which divide by `lastRange`). RSI/momentum divergence, exhaustion, and volume reversal now still run on a doji last bar.

2. **Claude rejecting on stale system EV/WR** (`coin-memory.js` → `buildValidationSection`). The validation prompt fed Claude system-wide EV (`avg $-6/trade`) and regime/approval WR (~35%) from pre-pivot contaminated history, and the decision framework treated negative EV as a rejection reason — so anything that squeaked through got rejected. **Fix:** a **recalibration mode** keyed on combined system WR. When `combinedWR < RECALIBRATION_WR_FLOOR` (0.42, needs n≥10): the regime line drops its per-trade EV (keeps WR/n), and the prompt swaps in a slimmed framework that tells Claude the system/regime EV+WR figures are stale and **NOT valid rejection criteria** — judge each candidate on **signal-level WR only** (the per-signal `[..%WR..]` data on each candidate line), not coin-specific history. **Auto-reverts** to the full framework once WR recovers to ≥42% — no code change needed.

3. **Adaptive threshold 4.0→4.5 in sideways — NOT actually a blocker** (kept as-is). MR setups already require score ≥4.5 (`entry-improvements.js:312/349`) and non-MR need ≥5.0 (`MEAN_REVERSION_PRIMARY`), so the 4→4.5 bump excludes nothing live. It shows in logs but is a no-op for current config. Don't "fix" it.

**Operational:** the `superduperbot-runner` cron was changed **2 min → 5 min** (it was staling/locking out constantly against the main bot's advisory lock).

**Watch after deploy:** scan logs should show `mr-15m-confirmed(...)` firing on flat tape (via RSI div / exhaustion, not just wicks), and `[CLAUDE BATCH]` approvals ticking up. The recalibration notice only appears in the prompt while system WR < 42%.

### Recalibration v2 — thin per-signal WR is no longer a reject basis (June 2026)

The original recalibration mode (above) insulated Claude from stale *system/regime* EV+WR but then pointed it at **per-signal WR** as the primary criterion — which is the **same poisoned well one level down**. Live (2026-06-21) Claude was rejecting every MR short citing `mr-stoch-overbought[sideways:33%]` / `mr-at-resistance[sideways:33%]`. Those numbers come from `state.signalStats[sig:regime]`, built in `adaptation.js` from `state.trades.slice(-80)` using **raw, un-decayed** win/loss counts (the 10-day decay only feeds `dynamicWeights`, not the WR string Claude sees), and shown at **n as low as 3**.

**The deadlock:** the MR pivot throttled volume to ~1 trade / couple days, so the 80-trade window **doesn't refresh** — it's still full of pre-2026-06-10 contaminated trades. Stale 33%-WR (n=3) → Claude rejects → no new trades open → window never rolls the old trades out → WR frozen at 33% forever. The "windowed stats self-heal in ~30 days" assumption breaks precisely *because* the pivot cut volume.

**Fix A (`coin-memory.js` → `buildValidationSection`, prompt/display-only — no state mutation, main bot only since the runner makes no Claude calls):**
1. **Surface sample size + a `thin` tag.** Per-signal lines now show `[sideways:33% n=3 thin]` instead of bare `[sideways:33%]` (global stats get a `thin` tag too). `RELIABLE_SIGNAL_N = 15`; below it = small-sample/stale noise. Previously Claude couldn't tell a 33% from n=3 (noise) from a 33% from n=30 (real). (Set to 15, not 10: a WR's 95% CI is ±25% at n=15 vs ±31% at n=10 — 10 was too few to auto-reject on; 15 sits just under the adaptive-weights system's own 20-trade sample gate.)
2. **Recalibration framework rewritten:** thin (n<15) signal WR is explicitly **NOT a valid rejection basis**; only n≥15 WR is trustworthy. Approve path is now `(a)` reliable signals ≥48% WR **OR** `(b)` thin/insufficient WR but 3+ aligned signals (confluence) at a meaningful score. AUTO-REJECT only fires when signals with **reliable** data (n≥15) are all <45% — thin signals are ignored for that test. The non-recalibration framework also gained "ignore signals marked thin".

This breaks the deadlock: Claude stops auto-rejecting on stale n=3 poison, takes confluence-backed trades, fresh data accrues, real WR emerges. Auto-reverts with the rest of recalibration once system WR ≥42%. Tests: `tests/recalibration-thin-wr.test.js`. **Watch after deploy:** candidate lines show `n=… thin` tags; in recalibration, MR candidates with thin WR but strong confluence start getting approved instead of the blanket 33%-WR rejection.

### Recalibration v3 — effN signal reliability + bear-regime re-enable (June 2026)

v2 had a hole: it only neutralized signals with raw **n<15**. A poisoned signal with **n≥15** (e.g. `ema-ribbon-bear` at 21% WR, n=24) still drove Claude's auto-reject — even though at near-zero trade volume that n=24 is entirely stale pre-pivot trades the last-80 window hasn't rolled out. This blocked **all bear trades** (every bear short leans on `ema-ribbon-bear`), leaving the bot idle whenever the regime turned bear.

**Root insight:** raw count is the wrong reliability metric at low volume. A signal is only trustworthy when it has real *recent* evidence.

**Changes:**
1. **effN signal reliability** (`adaptation.js` → stores `effN`/`decWinRate` per signal; `coin-memory.js` → `buildValidationSection` gates `thin` on `effN`, not raw count). `effN` = decay-weighted effective sample (10-day half-life, same decay already used for `dynamicWeights`). A signal with raw n=24 but all-stale trades has a tiny `effN` → tagged `thin` → ignored for auto-reject. Candidate lines now show `n=24 eff=3 thin`. This finishes the de-poisoning thread (signal WR was the last raw-un-decayed consumer Claude saw). Fallback to raw count for legacy state with no `effN`.
2. **Trend/breakout threshold 6 → 5** in the Claude framework (both recalibration and normal). Aligns with the code gate `MR_PRIMARY_THRESHOLD = 5.0`, so the whole pipeline gates at 5. Bear shorts scoring 5.5–5.9 (previously rejected on "<6") now qualify.
3. **Bear stays bidirectional** — no shorts-only restriction added; bear already permits longs and shorts (shorts naturally dominate via `REGIME_SIGNAL_MULTIPLIERS`, left as-is).

**Why this isn't just "re-enable the losers":** the bear-signal WRs that flagged them as losers are themselves poisoned (pre-#58–#61 buggy-era trades), so they're not a trustworthy verdict. effN stops trusting *stale* data without blindly trusting anything — fresh bear-era data now decides. **Risk:** no WR safety net on bear shorts until fresh data accrues; treat as a **monitored experiment**, watch the first ~20–30 bear trades and let real WR emerge. Tests: `tests/recalibration-thin-wr.test.js` (stale high-n→thin), `tests/adaptation.test.js`. **Watch after deploy:** bear candidates show `eff=N` tags; `ema-ribbon-bear`-only setups stop blocking on poisoned 21% WR; bear trades (both directions, mostly shorts) start flowing at score ≥5.

### Recalibration v4 — the displayed WR/EV must be the DECAYED number, not raw lifetime (June 2026)

v3 computed `effN`/`decWinRate` per signal but `buildValidationSection` (`coin-memory.js`) only used `effN` for the `thin` *tag* — the **headline WR it showed Claude was still raw lifetime `wins/count`**. So a signal with a non-thin `eff` (genuine recent sample) still displayed its poisoned *lifetime* WR (e.g. `trap-clean-sweep-bear 39%WR n=852 eff=24` → not thin → Claude auto-rejects on the dead engine's 39%). The thin-gate fired on the right metric; the *displayed number* was the wrong one. Three display paths were leaking raw WR into the prompt: per-signal global, per-regime-signal, and `setupPerf` (raw `getSetupStats`). **Fix:** per-signal lines now show `decWinRate` (decayed) when present, falling back to raw only for legacy state; `setupPerf` uses the de-poisoned `getSetupStatsRecent` (wired into the approval deps in `deps.js`, which previously only got the raw `getSetupStats` — sizing had the recent variant, approval didn't). Now the WR Claude judges on matches the thin/reliable flag and self-heals via the 10-day decay. Tests: `tests/recalibration-thin-wr.test.js` (displayed WR = decWinRate, not raw). **NOTE — sweep gate left intact:** the `liquidity-trap` no-confirmed-sweep `score=0` (`runner.js`) is *not* part of this — it is LT-only (doesn't touch bear/trend shorts) and is documented-intentional (see Scoring Symmetry Audit). De-poisoning the WR is what unblocks bear shorts; the sweep gate is a separate, validated protection and was deliberately NOT converted to a penalty.

### Recalibration v5 — the confluence approve-rule made BINDING (July 2026, deadlock #4)

With the infrastructure healthy (post timeout/watchdog fix) and v1–v4 deployed, the bot was *still* at zero trades — and the logs finally showed why cleanly: **31 qualified candidates, 15 fresh Claude reviews, 0 approvals** (2026-07-02→03). Every rejection followed the same template: *"all signals thin → falling back to confluence → only 3 aligned signals — marginal → reject."* But rule (b) of the recalibration framework literally said approve on "3+ aligned signals (strong confluence)" + score met. Claude was treating the approve rules as necessary-but-not-sufficient — anchored by the framework's opening "DEFAULT = REJECT", it read "3" as "bare minimum = marginal" and kept rejecting candidates that met (b) to the letter (CL: exactly 3 aligned MR signals + score ≥4.5 → rejected as "only 3"; PNUT: 5 signals + score met → rejected circling back to thinness, which the prompt explicitly forbids). Same self-sustaining deadlock as v2/v3, one level up: no approvals → no fresh trades → everything stays thin → confluence is the only approve path → rejected as marginal.

**Fix (`coin-memory.js` → `buildValidationSection`, recalibration branch only, prompt-only):** the framework now states the rules are **BINDING** — if (b) is satisfied, APPROVE; "exactly 3 aligned signals IS sufficient confluence — do NOT call 3 'marginal', 'only 3', or 'the bare minimum' and reject"; no rejecting candidates that meet (a)/(b) for thinness, small samples, stale stats, or any criterion not listed. "DEFAULT = REJECT" replaced with the precise "REJECT only when neither (a) nor (b) is met, or AUTO-REJECT fires." Two tightenings so binding-approve stays honest: `time(±x)` hour-nudges are excluded from the aligned-signal count, and every verdict must **name the rule it applied** — (a), (b), no-rule-met, or auto-reject — so log review is unambiguous. Also switched (a)/auto-reject wording from `n≥15` to `eff≥15` for consistency with the thin tag (which gates on effN since v3). Auto-reverts with the rest of recalibration at system WR ≥42%. Tests: `tests/recalibration-thin-wr.test.js` (binding language, time-nudge exclusion, rule-naming). **Watch after deploy:** rejection reasons should start citing the rule applied; candidates with 3+ real aligned signals + score met should APPROVE instead of dying as "marginal"; if approvals overshoot (low-quality 3-signal setups flooding in), the knob is the aligned-signal count in rule (b) — raise 3→4 rather than reintroducing soft language.

### Recalibration v6 — rule (b) enforced in CODE, prompt-lawyering abandoned (July 2026, deadlock #5)

v5's binding language deployed and worked *as written* — verdicts named their rule, time-nudges were excluded — and the bot **still** approved nothing: **65 qualified → 34 fresh Claude reviews → 0 approvals** (07-04→06, regime now bull, trend candidates). The new escape (24/34 rejections, 71%): Claude read rule (b) — "WR data is thin/insufficient but 3+ aligned signals fired" — as requiring the aligned signals to **not be thin**, several verdicts literally restating it as "Rule (b) requires 3+ aligned signals **with eff≥15**". That's the rule's exact opposite, and unsatisfiable: after weeks of no trades every signal is thin by definition (TRIA: 5 aligned signals named, score confirmed ≥5, rejected "because all fired signals are thin"). 6 more invented an RSI/overbought veto that isn't in the framework; ~4 were legitimate. Lesson after five prompt iterations: **an anchored-to-reject LLM will always find another escape — stop patching prose, enforce the rule mechanically.**

**Fix (code, not prompt):**
1. **`applyConfluenceOverride`** (`bot/runner-utils.js`, pure; wired in `runner.js` after `resolveClaudeValidations`) — during recalibration, a Claude **rejection** is overridden to a stage when rule (b) holds mechanically: **3+ non-time signals** (score threshold does the alignment work — contra signals carry no positive weight), **score ≥ setup threshold** (LT 7 / MR 4.5 / else 5), and **zero fired signals with reliable recent data** (effN≥15 globally or in-regime — if reliable data exists, Claude's WR judgment is legitimate and stands; raw-count fallback for legacy stats). Caps: **max 2 overrides/run**, **0.5× size** (`candidate.overrideSizeMult`, applied in `execution.js`). Trades carry `approvalType: "confluence-override"` so `analyze-trades.js` can judge the route once ~20-30 trades accrue. Claude's prose verdict is preserved inside the override reason as a risk note (`Claude said: …`). `fallback-rejected` (Claude never reviewed) is NOT overridden. Log tell: `[CONFLUENCE OVERRIDE] N Claude rejection(s) overridden…`.
2. **`getRecalibrationState`** (`coin-memory.js`, exported) — single source of truth for the recalibration flag, shared by the prompt and the override. **Fixed a latent bug found during extraction:** the old inline code summed `autoStats.wins + claudeStats.wins`, but `getApprovalStats` never returned a `wins` field — so `combinedWR` was permanently 0 and **recalibration mode could never auto-revert**. Now computed correctly (`winRate × count`), and `confluence-override` trades count toward the recovery WR so the trades the override opens can lift the system out of recalibration (WR ≥42% → override + recalibration prompt both self-disable).

**Risk bounds:** the override narrows the Claude gate for thin-data candidates only, bounded by: 0.5× size, 2/run cap, reliable-data escape hatch, and every downstream hard gate still applies (risk gates, min-RR, correlation/cluster caps, MR gates, sweep confirmation, LT batch cap). Claude retains full veto power the moment any fired signal has eff≥15. Tests: `tests/confluence-override.test.js` (override conditions, caps, thresholds, reliability escapes, recalibration-state math incl. the wins-bug regression). **Watch after deploy:** `[CONFLUENCE OVERRIDE]` lines and `confluence-override` OPENs at half size; if the route's WR is poor after ~20-30 trades, tighten via the aligned-count (3→4) or drop `maxOverrides` to 1 — in `applyConfluenceOverride`'s defaults.

### Poisoned-stats audit + sizing de-contamination (June 2026)

A full audit of every learned-stat store (prompted by "is anything else poisoned?") found the most *material silent* drag wasn't in the Claude prompt at all — it was **position sizing**. Two sizing consumers read `getSetupStats(state.trades, setupType)`, which filters the **whole last-500-trade window with NO recency/decay** (`stats.js`), so pre-2026-06-10 contaminated trades count at full weight:
1. **`computeKellySizing`** (`execution.js`) — drove MR to `kelly:-0.130 mult:0.50` (half size).
2. **`getAdaptiveSetupDecision`** (`stats.js`) — drove the `Setup decision … sizeMult=0.85 ev=-6.52` cut, *and at `count≥30` with negative EV returns `allow:false` — a hard block*. MR's window count (~24) was just under 30; once it crossed, **all MR entries would have been blocked** on stale EV. A latent landmine, not just a size cut. (Both stack: 0.50 × 0.85 ≈ MR sized to ~42%.)

**Fix (`stats.js` `getSetupStatsRecent` + `MIN_EFF_RECENT_SETUP = 6`; permanent, not a recalibration toggle):** a decay-weighted (`10-day half-life`, mirroring `adaptation.js`) setup-stats variant returning `count` (raw, for min-sample gates) + `effN` (decayed effective sample) + decayed WR/EV. Both sizing consumers now use it; when `effN < 6` (recent evidence too thin) they **stay neutral (`sizeMult/mult 1.0`, `allow:true`)** instead of acting on stale data — so stale EV can neither shrink size nor block. Self-heals continuously via decay; no future revert. Tests: `tests/setup-stats-recency.test.js`. **Note:** `getSetupAdjustedThreshold` and `regimeStats` (cumulative, n>1000 so contamination is diluted) and `dynamicWeights` (windowed-80 + decay + 0.6–1.4 cap) were judged low-impact and left as-is.

**Also (Fix 2, recalibration-gated, auto-reverts):** the **setup-performance EV line** shown to Claude (`buildValidationSection`) was the one poisoned input recalibration *didn't* suppress — it now drops EV (keeps WR/n) while recalibrating, and the preamble's "stale, not a reject basis" clause now explicitly names **setup-level** alongside system/regime. Reverts to full EV at WR ≥42%.

---

## Seeding Playbook (resetting contaminated learned stats)

The bot's learned state is part windowed/decayed (self-heals) and part **cumulative**
(needs explicit reset). When a bad stretch of trades — e.g. the duplicate-instance +
broken-Claude period — drags the bot, reseed the cumulative stats from a clean backtest.

**What needs resetting vs what self-heals:**
- `regimeStats` — CUMULATIVE, never forgets → reseed (though n is large, so a bad month is a small fraction)
- Setup/approval stats (`stats.js`) — scan last 500 `state.trades` → only clears if you prune the `trades` table
- `dynamicWeights` / `signalStats` — WINDOWED last-80 + 10-day decay → self-heals in ~30 days
- `coinHistory` — last-20 per coin → self-heals
- Drift warning / live health — last-100, display-only → self-heals

**Backtest commands (`backtest.js`):**
- `node backtest.js --no-db` — dry run, prints metrics (setup/regime/cap/**approval-route**/signals), writes nothing. **Always do this first.**
- `node backtest.js --seed-safe` — overwrites `regimeStats` + `signalStats` only, leaves `dynamicWeights`. **Preferred.**
- `node backtest.js --seed` — also overwrites `dynamicWeights` (risk: imports backtest-fitted weights). Avoid unless intentional.
- `--months N` sets the window; `--seed`/`--seed-safe` default to 12m.
- The backtest's `simulatePosition` is its OWN copy of exit logic — keep it in sync with `bot/exits.js` (e.g. the 5.5×ATR TP3 target). Weights/scoring/correlation flow in via imports automatically.

**Recommended sequence:**
1. Merge all strategy fixes to `main` (the seed must reflect deployed code).
2. `node backtest.js --no-db` → judge realism. Healthy = WR/PF near live baseline (≈43.6% / 1.52), EV modestly higher. **Reject if it looks too good** (WR 60%+/PF 3 = overfit).
3. Seeding writes to **production Postgres**, so run it where `DATABASE_URL` is set. The `apply-seed-job` one-off was **deleted** — recreate a Railway one-off (config-as-code → a dedicated `railway-*.json` running `node backtest.js --seed-safe`, `DATABASE_URL` referenced from `${{Postgres.DATABASE_URL}}`). Do NOT run it from a dev sandbox (no `DATABASE_URL`).
4. Confirm job logs: `✓ regimeStats: N seeded`, `✓ signalStats: N seeded`, `safe-seed mode: leaving dynamicWeights unchanged`.

**Seeding caveat (learned this session):** `--seed-safe` only meaningfully sticks for `regimeStats` (cumulative). `signalStats`/`dynamicWeights` are **recomputed from `state.trades.slice(-80)` every run** (`adaptation.js` → `updateDynamicWeights`), so a seed of those is overwritten on the next cycle. To actually change windowed stats you must change the underlying `trades` table (e.g. `prune-trades.js`), not seed. A full `--seed` is near-useless for fixing live performance for the same reason.

**June 2026 dry run (15 coins, 3251 trades, 12m):** WR 44.7%, PF 1.52, EV $6.22, DD 9.43% — believable, matched baseline. Approval route: auto WR 45.9%/EV $7.27 vs claude-routed WR 41.4%/EV $3.40 (confirms Claude-gate candidates are genuinely weaker — running with Claude broken hurt).

---

## Edge-Recovery Gates (June 2026 — backtest-vs-live reckoning)

**The reckoning:** the 12m backtest projected **+$6.22 EV/trade** (~+€20k). The first
clean post-fix live sample (50 trades, system healthy since 2026-06-10, after the
duplicate-instance + broken-Claude fixes) delivered **−$6.81 EV/trade**. A ~$13/trade
in-sample→out-of-sample collapse = textbook **overfitting**. The tell: live, the score
no longer separates winners from losers (**winners avg 5.33, losers 5.27**). The weights
were fit to the backtest window and memorized it; they don't generalize.

**Why the backtest overstates (don't trust its profit number as a forward expectation):**
1. Weights (`dynamicWeights`/`signalStats`) are fit on the same history the backtest replays — in-sample score separation is circular.
2. `backtest.js` `simulatePosition` is an optimistic, separate exit sim — no slippage, funding, partial-candle gaps, or missed fills.
3. 12m averaging blends favorable trending months (April carried it — strip the one +$2,092 day and the other 59 days are −$1,400) with the current chop. A long-biased trend system bleeds in non-trending/bear regimes.

**The post-fix breakdown (where edge actually lives — use `analyze-trades.js`):**
- Profitable pockets only: **mean-reversion** (+$99, n=5), **sideways regime** (PF 4.32, +$75, n=5), **Claude-gated** (PF 1.70, +$42, n=7).
- Bleeders: **blind auto-approval** (−$383, 43 trades, 33% WR), **momentum** (−$294, 22% WR — worst setup), **trend/momentum shorts** (−$184, 25% WR). Almost everything dies by stop-loss.

**Three gates added to shrink the bot to its demonstrated live edge (`bot/config.js`):**
1. **`REQUIRE_CLAUDE_APPROVAL = true`** — no blind auto-approval; every survivor routes through Claude (or a cached Claude verdict). Wired via `autoApproveFn` in `runner.js` (`REQUIRE_CLAUDE_APPROVAL ? () => false : autoApproveSignal`), so `autoApproveSignal`/`routeToApprovalLists` stay pure. **Side effect:** the fast-scan runner now only opens `claude-cached` entries (it makes no Claude calls), and when Claude budget hits ≥90% the bot stops opening new entries (fail-safe — `applyClaudeSpendGuardrail` dumps to autoList which `autoApproveFn` then rejects).
2. **`DISABLE_MOMENTUM_SETUPS = true`** — blocks `setupType === "momentum"` at qualification (`runner.js` phaseScan, reason `momentum-disabled`). Note: momentum in bull regime is remapped to `bull-continuation` upstream (`scoring.js:826`) and is NOT blocked — only raw non-bull momentum.
3. **`SHORTS_BEAR_ONLY = true`** — blocks shorts when `regime !== "bear"` AND `setupType !== "mean-reversion"` (reason `shorts-bear-only`). **MR shorts are deliberately exempt** — they're contrarian fades that only fire in sideways and were net-profitable.
4. **`MEAN_REVERSION_PRIMARY = true`** (the MR pivot) — non-MR setups must clear `MR_PRIMARY_THRESHOLD` (5.0) to even be considered; below that they're rejected `mr-primary-mode`. MR setups always pass this gate. Net effect: the bot trades mean-reversion freely and lets decent-quality (score ≥ 5.0) trend/breakout setups reach Claude. Originally the bar was `claudeThreshold` (6) — lowered to 5.0 (June 2026) to avoid over-filtering now that regime multipliers, kill-list, and new indicators improve upstream score quality.

**Per-signal out-of-sample lift (the evidence behind the MR pivot — `analyze-trades.js` "By Signal"):**
Every mean-reversion/fade signal showed positive lift, every trend/momentum signal negative — a clean split:
- **KEEP (positive lift):** `mr-stoch-overbought` (+$21.76), `mr-at-resistance` (+$21.76), `stochrsi-cross-down` (+$20.62, n=13), `above-VWAP` (+$18.02), `15m-shooting-star` (+$14.79).
- **PRUNE (negative lift):** `4h-macd-cross-up` (−$20.07, n=18 — worst high-sample), `4h-obv-div-bull` (−$17.70, n=13), `mild-trend`/momentum (−$10.77, n=23), `4h-bb-expansion-*`, `ema-ribbon-bear`/`h4-bear` stack, `bear-adx-confirmed`, `h4-bull`/`ribbon-h4-align-bull`.
- Caveats: trust the big samples (n≥13), ignore n=4-5 rows; co-firing signals (identical n/lift) can't be separated; `time(±x)` rows are hour nudges, not signals. Sample was ~51 trades — directional at the family level, confirmed by setup/regime/direction breakdowns and theory.
- **`lift` = EV(trades with signal) − EV(trades without)**; computed from live post-fix trades, so genuinely out-of-sample. The score itself had no separating power live (winners 5.33 vs losers 5.27), which is *why* signal-level (not score-level) pruning was the right lever.

**Diagnostic tools (run via a Railway one-off with a dedicated config file so `railway.json`'s `npm start` doesn't override the start command):**
- `prune-trades.js` + `railway-prune.json` — per-day WR/PF/EV breakdown; scoped transactional delete (dry-run by default; `PRUNE_FROM`/`PRUNE_TO`/`PRUNE_APPLY` env vars). **Note:** pruning was investigated and rejected — the cleanest post-fix data is still net-negative, so contamination was not the cause.
- `analyze-trades.js` + `railway-analyze.json` — post-fix breakdown by setup/regime/approval/direction/exit-reason/score (`ANALYZE_FROM`/`ANALYZE_TO`).

**Root-cause read (overfitting):** the design *is* overfit — too many indicators + adaptive weights (`dynamicWeights`/`signalStats`) that continuously re-fit the last-80 trades, so the model perpetually chases recent noise. The backtest fits and tests on the same data (weights flow in via imports; `simulatePosition` is an optimistic separate exit sim), which is why it projected +$6.22 EV/trade while live delivered −$6.81. **The MR pivot above is the first response.** Still pending: (1) **walk-forward validation** — judge any future change out-of-sample, never on the in-sample backtest; (2) larger-sample re-run of the signal-lift analysis once ~100-150 clean MR-era trades accumulate; (3) possible regime-conditional re-enabling of trend signals if the early $10k→$12k run turns out to be trend-in-a-trending-market (trace with `analyze-trades.js --from all`). Treat the backtest profit figure as unreliable going forward.

---

## Robustness / anti-overfit pass (June 2026)

After the de-poisoning work, structural improvements that add edge *without* adding fitted parameters (the bot's core disease is too many history-fitted knobs chasing the last-80-trade noise).

**1. Walk-forward / holdout validation (`backtest.js` → `walkForwardReport`/`foldMetrics`).** `node backtest.js --no-db --walk-forward [--folds N]` splits trades into N time-ordered folds and reports per-fold metrics + an explicit in-sample (folds 1..N-1) vs out-of-sample (final fold) comparison with an **IS→OOS EV-gap overfit flag**. The strategy params are static (hand-tuned on history) and `scoreFromCandles` runs with empty `dynamicWeights`/`signalStats`, so the overfitting lives in the static config — a large IS→OOS gap is the tell. **Rule going forward: judge every change on the OOS fold, never the blended/in-sample number.** Purely additive (reads `allTrades` by `entryTs`). Tests: `tests/walk-forward.test.js`. **Note:** the backtest is *ungated* (uses `scoreFromCandles` + score≥8 auto-approve, not the live Claude/MR-pivot/bear gates) and runs exits on 1h, so absolute EV isn't a live forecast — trust the *relative* A/B and the IS→OOS gap, not the headline number. It also uses its OWN sizing (`backtestSymbol`), so `execution.js` sizing changes aren't exercised by it.

**2. Volatility-targeted sizing (`execution.js`).** The base was *already* vol-targeted — `size = riskAmount / slDist` where `riskAmount = equity × risk%` and `slDist` is the ATR-based stop distance (constant dollar risk per trade; tight-vol coins sized up, wild coins down). What corrupted it was the multiplier stack: `getSetupRiskMultiplier` and `getApprovalRiskMultiplier` both read the **full 500-trade window with NO decay** (poisoned). **Removed both.** Conviction now comes only from de-poisoned recency-weighted dials (effN-gated Kelly + setup decision) + structural cuts (drawdown, MR confirmation quality). Removing fitted distortions from a correct structural base = robust, zero new overfit surface.

> **A trailing-exit experiment (15m chandelier + S/R) was tried and REVERTED — it is NOT in the code.** The walk-forward A/B rejected it out-of-sample (it clipped the TP2/TP3 fat tail), so it was removed entirely; the existing post-TP2 graduated trail is what runs. Full write-up in "Known Issues & History → Reverted" below. (Mentioned here only so nobody rebuilds it.)

---

## Entry-Flow Fixes (July 2026 — PR #71, log analysis)

Railway log analysis (main bot + runner, 2026-07-13→14) revealed three entry-flow issues where gates and overrides were fighting each other:

**1. EMA distance block threshold raised for non-MR setups** (`bot/entry-policy.js` → `applyEntryFilters`). The `blockThreshold: 1.8` was killing trend/breakout entries in bull regime — these setups are *naturally* extended from EMA21 at 2.0–2.5× ATR, which is healthy for directional trades. Now: **MR keeps the tight 1.8× threshold** (overbought MR entries near EMA21 is the correct behavior); **non-MR setups use 3.0×** (`Math.max(policy.blockThreshold, 3.0)`). Tunable: the 3.0× floor is in `applyEntryFilters`; raise to allow even more extension, or lower to tighten. Tests: `tests/entry-policy.test.js`.

**2. Pre-filter before Claude calls** (`bot/runner.js` → `phaseScan`). `applyEntryFilters` ran *after* Claude approval inside `_stageCandidateEntry` — so the bot spent Claude budget on candidates that would be structurally blocked anyway (e.g. `ema-distance-block`). Now: `claudeList` candidates are pre-filtered through `applyEntryFilters` before the batch call. Blocked candidates log `Pre-filtered before Claude: <reason>` and are finalized as `pre-filter:<reason>`. Only survivors go to Claude. The post-Claude `_stageCandidateEntry` still runs `applyEntryFilters` (belt-and-suspenders — e.g. if price moved between pre-filter and staging).

**3. Confluence override restricted to MR setups only** (`bot/runner-utils.js` → `applyConfluenceOverride`). The override was designed for recalibration-mode MR candidates that Claude rejected on thin data — but it also fired for trend/breakout/LT setups, re-opening exactly the negative-EV trades the MR pivot was designed to suppress. Now: `if (c.setupType !== "mean-reversion") continue;` skips non-MR candidates. The override's caps (2/run, 0.5× size) and reliability escape hatch are unchanged. Tests: `tests/confluence-override.test.js`.

**#4 investigated, left as-is:** `getAdaptiveSetupDecision` (`stats.js`) blocking trend setups (`trend blocked n=134 ev=-6.04`) is using decayed stats correctly — trend setups genuinely have negative recent decayed EV. The blocking is legitimate behavior, not a poisoning artifact. Fixes 1-3 redirect the bot toward its profitable MR edge rather than forcing through negative-EV trend entries.

**Watch after deploy:** `ema-distance-block` rejections should drop significantly for trend setups; `Pre-filtered before Claude:` should appear for any remaining structural blocks (saves budget); `[CONFLUENCE OVERRIDE]` should only fire for MR setups. If trend entries in bull still get blocked, check whether it's the EMA gate (raise 3.0→higher) or the adaptive setup decision (legitimate negative EV).

---

## Sideways / Mean-Reversion Overhaul (Dec 2026)

Rules live in **`bot/mean-reversion.js`** (pure, shared by the live runner and `backtest.js`).
**None of the thresholds were fitted or validated on live prices** — OKX is unreachable from the
dev sandbox. Judge on ~30+ live MR trades; prefer switching a feature off over tuning it.

| Feature | Off-switch (`=false`, set on BOTH main server and runner) | What it does |
|---|---|---|
| Single entry | `MR_SINGLE_ENTRY` | MR opens in one fill. No T2/T3, no DCA. Other setups still scale 40/35/25. |
| Mean take-profit | `MR_MEAN_TP` | 65% closed at the EMA/VWAP mean; stop → breakeven after fees; rest aims 0.25 ATR short of the far range edge, max 24h. Far side <0.5 ATR past the mean → 100% at the mean. |
| Range check | `MR_RANGE_CHECK` | Per coin, 72×1h: choppiness ≥38.2 and ≥2 separate touches per side. Reasons `mr-coin-trending`, `mr-no-range`. |
| Open interest | `MR_OI_FILTER` | Price moved ≥0.5 ATR into the entry over 4h: OI ≥+3% blocks (`mr-oi-building`); OI ≤−2% adds the tag `mr-oi-flush` (no score, so no extra leverage). |
| BTC shock | `MR_BTC_SHOCK_FILTER` | Any BTC 15m bar in the last hour >2.5× normal and >0.6% blocks new MR (`mr-btc-shock`) and cancels waiting MR limits. |
| Limit entry | `MR_LIMIT_ENTRIES` | Rests at the range edge (0.1–0.5 ATR away) for 60 min. Needs trade-through after placement. Stop keeps its distance; the mean target is a level and does not move. |

- **Liquidations are inferred, not read.** OKX publishes them only on a websocket; this bot polls.
- **New lookups fail open** and `fetchOpenInterestHistory` bypasses the API circuit breaker on purpose.
- **Fees are now real** (all setups): 0.05% taker / 0.02% maker on `size × price` (leverage included).
  `trade.pnl` is NET; `grossPnl` and `fees` are in the trade's `raw`. Funding and slippage are still
  NOT modelled live. Trades before this change are gross — do not compare across it.
- **Stop floor fixed:** `MR_MIN_STOP_DISTANCE_PCT` was tested against 2.0 ATR while MR stops are 1.2 ATR
  (`MR_SL_ATR_MULT`), and the `scoreSidewaysMeanReversion` rescue path skipped it entirely.
- **MR sizing:** the 10%-of-equity cap binds on practically every trade and erased all "half size"
  multipliers. For single-entry MR the multipliers now scale the cap. **Still true for other setups.**
- **PR #76 repair:** it fed bar highs/lows into `maxFavorable`, which drives the trailing stop. Excursions
  now live in `mfePrice`/`maePrice`; `maxFavorable` is price-only again.
- **Old-wick guard** (`barExtremesSinceEntry`, all setups): a 15m bar that opened before the entry, the last
  scale-in, or a breakeven stop move no longer triggers exits with its older high/low.
- **PR #75 repair:** a queued limit was logged as `opened`. Outcomes are now `queued`, then
  `opened/limit-filled` or `cancelled/limit-cancelled`.
- Tests: `tests/mean-reversion.test.js`, `tests/classifier-hysteresis.test.js`.

---

## Bull/Bear Review + Research Tool (Dec 2026)

**Bear label fix (`bot/runner-utils.js` → `buildRegimeConsensus`).** `markovProb` is the chance that BTC's next
day is **UP** (`regime.js`: `transitions[state][0]`, 0 = up day). A 2-of-3 bear vote required `>= 0.55`, i.e. a
likely up day. Now `<= 0.45`. Unanimous 3/3 bear still needs no confirmation.

**What the first 575 trades say (455 positions, net of estimated fees):** bull −$531 (n=47, 30% WR), bear −$20
(n=37, 24% WR), unlabelled pre-late-May +$618 (n=285). The best 10 made +$6,170, the other 445 lost −$6,990: any
idea that caps winners is suspect. Breakdown shorts were 0 for 8. Small samples — hypotheses, not findings.

**`npm run research` (`research.js`)** tests ideas on ~24 months × 60 coins of OKX 15m candles. No trades, no
database. Compares each idea with today's rules: BETTER/WORSE needs 60+ trades a side, a week-block bootstrap 95%
range clear of zero, and the same sign in both halves. **That rule was fixed before any results existed; don't
loosen it.** `RESEARCH_COINS` / `RESEARCH_MONTHS` shrink a run. It serves plain text on `$PORT`, so it passes the
`/health` check from `railway.json`, and exits 0 when done.
- Fairness check: on random walks at zero cost every exit rule averages ~0. Repeat this after touching the
  simulator; the first version used hourly bars and showed a fake +$1/trade.
- Not simulated: Claude approval, 15m confirmations, position caps, funding, DCA, open interest. Survivorship bias:
  coins delisted during the year are missing.

**`backtest.js` is not trustworthy:** it looks ahead (uses the 4H and daily candle that is still open at the signal
hour) and fills scale-ins at the original entry price. Prefer `research.js`.

**`checkBearShortExit` is dead code:** `_bearRegime` is never stored on the position, so it has never run live.
Leave it that way: it would trail the stop 0.1 of a *15m* ATR behind price after a tiny gain.

---

## Position Check, News Guard, Combined Replay (Dec 2026)

- **Position check (`bot/position-check.js`) — LIVE, by the user's decision (23 Dec): it closes trades and sends only the
  normal CLOSE message. No "would have" messages.** Once per closed 15m candle per position, whichever service gets there
  first. Two candles in a row against the trade: trend = 15m MACD and 24h VWAP → `indicators-against`; sideways = closes
  beyond the prior 3-day range → `range-broken`. Only before the first take-profit, so it cannot cut long winners. The
  coin then rests 4h+. NOT proven on real prices: read "Position check" in the research report; if WORSE, switch it off.
  Off: `POSITION_CHECK=false` on both services.
- **Claude tokens:** `certainRefusal` (`bot/execution.js`) runs before Claude: drawdown halt, blocked setup, blocked coin →
  no call. In the 1-2 Sept logs 48 of 63 approval calls (78% of their cost) were made during the drawdown halt, when nothing could open. A Claude
  "no" now stands 60 min for the same setup (was 20), a "yes" 20 min; the verdict cache is shared by both services.
  Runner-without-Claude was considered: it would delay entries up to 15 min and save little once this waste is gone.
- **News guard (`bot/news.js`).** Replaces CryptoPanic (free API withdrawn 2026, failing silently). OKX delisting notices
  + four RSS feeds. Bad news blocks NEW trades in that coin for 24h (delisting 7 days) and cancels waiting orders. No
  score boost, no Claude calls, majors never blocked. Every source is logged (`[NEWS] CoinDesk: 25 ok | …`); Telegram
  after 12h with all dead. **URLs untested from the sandbox: read the first `[NEWS]` line.** Off: `NEWS_FILTER=false`.
- **`fetchAllContracts` skips swaps with `expTime` set** (OKX fills it in once a delisting is announced).
- **`updateDynamicWeights` now really runs every run**; it sat below an early return and only ran after a close.
  Weights with 10-19 trades no longer multiply on every call.
- **Research run killed twice (23 Dec):** the host sent SIGTERM ~70 s into the testing phase and restarted it, so it
  looped. Cause not stated in the log; the process held ~25 MB per coin and never let its web server answer while
  testing. Now candles are packed, the loop yields every 50 hours, memory is in each progress line, and a SIGTERM
  prints `RESEARCH STOPPED BY THE HOST` and exits 0 so it does not loop. If it recurs, lower `RESEARCH_COINS`.
- **Research:** new position-check comparisons and section 7, `replayShared` = both bots on one account with the live
  limits, without Claude. On random prices the position check once scored "BETTER" by $0.15 (it saves scale-in fees),
  so treat differences below ~$0.30 per $1,000 as nothing.

---

## Trade Building, After-Close Tracker, Final Test (24 Dec 2026)

- **Nothing is added to a winning trade (the user's decision).** T2/T3 scale-ins are gone, so older notes on tranches are
  history. A trade opens with 2/3 of its planned size (`FIRST_ENTRY_SHARE`). The last third is one cheaper buy
  (`checkDCA`): price 0.8-1.5 of the entry's 1h ATR against us, open 1h+, before the first target, 15m position check not
  against it, and `averageDownCheck` says yes (3 of 5 hourly readings, never when MACD and VWAP are both against).
- **The stop never moves away when averaging down.** A full loser now costs about 1.3-1.7 ATR of the plan (was ~0.8).
- The 3h/6h stop shrinking no longer runs live: it closed every trade before a cheaper buy could happen. The stop goes to
  entry at the first target. MR (paused) still opens in one go and never averages down.
- **After-close tracker (`bot/after-close.js`)**: for 48h after a close, which came first: 1 ATR further our way ("early")
  or 1 ATR back ("right")? Counts per exit reason in `state.exitReview`, shown on `/pnl`. Luck gives ~50/50. It changes no
  rule by itself: change an exit only if live counts AND the research say the same, 60+ cases, then test the change.
- **`npm run research` = `flow-research.js` (test 1) then `research.js --trades` (tests 2 and 3).** `npm run research:all` is the old
  full report. Test 1: taker flow, funding, open interest/long-short ratios from data.binance.vision, one ridge model
  refitted monthly on the past, market-neutral, judged Jan 2025 onwards. Only "all three together" decides. Test 2: the
  rules above against the old ones, 15m/30m momentum, Fibonacci 38-62%, support/resistance, after-exit.
- **Test 3 (`combined-research.js`), the closest to a finished bot, at the user's request:** the bot proposes trades (bull,
  bear, and coins trending alone in sideways markets) under the live rules; one model sees the new data, 15m/30m, Fibonacci,
  levels, score, strength and label together, is refitted monthly on trades already closed, and takes the best third.
  Learns from mid-2024, judged from Jan 2025. The log ends with `=== THE DECISION ===`.
- **Stop rule (the user's decision, fixed before the results): if no test says PASSED, the project ends.** Do not tune
  to rescue it. Filters inside test 2 that look good are only leads.
- **Storage (`research-store.js`)**: with a Railway volume on the research service, history is kept and only new data is
  fetched. It finds the volume through `RAILWAY_VOLUME_MOUNT_PATH`. Finished coin-months are never asked for again.
- Simulator fairness, zero cost, random prices: new rules $0.01-0.05 per $1,000, old scale-ins +$0.19. Coarse price steps
  add up to $0.30, so treat differences below that as nothing.

---

## Research Result, Pause, Learning Phase (23 Dec 2026)

**First full research run (60 coins, 28 Dec 2025 → 23 Dec 2026, per $1,000, after costs):** today's rules lose. Both bots
on one account: 3,004 trades, -$0.65 each, about -$161 a month; bull -$1.08, sideways -$1.09, bear +$0.76 (not proven).
Position check on trend trades: BETTER, +$0.28 (small; the same check gains $0.10-0.18 on RANDOM prices, by paying fewer scale-in fees). Stop to entry only at the first target:
-$0.46 → +$0.59, NO PROOF. The 22 Dec sideways exits (-$2.25 vs -$1.40) and range check (-$3.38 allowed vs -$1.38
blocked) leaned the WRONG way. Score 8+ was the worst band (-$2.05) and gets the most leverage.

- **Sideways trades are paused** (`mrFlags.trading`, reason `mr-paused`). `MR_TRADING=true` on BOTH services brings them
  back. Non-MR setups are already blocked in sideways, so the bot simply waits there.
- **Learning phase** (`LEARNING_POSITIONS = 50` closed positions, `learningDecision`): after the 22 Dec reset there was no
  history, and Claude's framework says DEFAULT = REJECT without one, so he refused all 6 candidates in 90 minutes and
  always would have. Until 50 positions have closed, a fixed rule decides (every gate passed + 3 real indicators), half
  size, max 2 per run, `approvalType: "learning"`, no Claude call. Never when `LIVE_MODE=true`.
- **Second run (2 years, 23 Dec): NO indicator and NO play has a proven edge after costs.** Of 80 indicators none was bad
  in both years or good in both years; most changes of sign are luck. Dropping the recent year's failures made the year
  before WORSE. Position check: -$0.05 on the year before, so its +$0.28 did not repeat. Bear shorts: +$0.76 in the
  account replay for 2026 but -$2.96 for 2025. Best lead, not proven: bull longs with stop to entry only at TP1 plus the
  position check (+$1.83 in 2025, both halves positive, but coins picked today flatter past longs). Do not tune the
  existing indicators further; a new source of information is needed.
- **Fixed 23 Dec:** "half size" (learning phase, confluence override) was erased by the 10% cap, so the first learning
  trades opened at FULL size; the EMA-distance penalty was taken twice (score 1.6 instead of 3.6).
- **Third run (23 Dec, section 12): none of the five sideways strategies passed.** Trending alone -$0.16 (today's exits)
  and +$0.01 (looser stop); strong/weak 7d -$0.15, 28d -$0.67, fade 1d +$0.12 a day. Nothing went live.
- **Indicators by market:** of the 64 with results in both years, 38 kept the same sign (32 expected by pure luck).
- **Leverage is capped at 4x for every trade** (`MAX_LEVERAGE`, the user's decision, 23 Dec). Positions opened before keep
  what they had. The balance line in the logs now includes open gains and losses; `/pnl` no longer counts realized
  profit twice in "Return".
- **Sideways must be traded (the user's decision), with its OWN strategy, not the paused one.** Candidates are in research
  section 12: coins trending by themselves while BTC is flat; daily strong-vs-weak baskets (follow 7d, follow 28d, fade
  1d). Fixed beforehand: only one that says MAKES MONEY goes live, on both services.
- **Research now covers 2 years.** Sections 1-7 run on the EARLIER year. 8: each play, with the cause (ENTRY / EXIT /
  FEES / NO EDGE, only when proven). 9: each indicator against other trades of the same market and direction, both years. 10: fixes chosen on the
  recent year, judged only on the earlier one. 11: weekly long-strongest / short-weakest portfolio.
  **Never pick a fix from the same year that judges it.** Switch nothing on unless section 10 says BETTER, and note that
  BETTER than a losing rule can still lose: read "Does any version make money".

**Order book / new data, reviewed 23 Dec:** order-book imbalance predicts seconds, not hours, and its edge is far below
taker fees; a bot that looks every 5 minutes cannot use it for direction. Its only sensible use here is as a safety check
on entry (spread and depth). Better candidates for a bot of this speed: aggressive buy/sell flow at the quarter-hour
(4-12h horizon), relative strength between coins, cross-coin funding. History for flow, open interest and long/short
ratios is free at data.binance.vision.

---

## Final Test Result and the Last Test (24 Dec 2026)

- **Final test, 23 Dec: all three FAILED (STOP).** Test 1 -$0.14 a day; test 2 -$2.33 a trade (proven loss, 4,439 trades); test 3,
  the learning bot, -$0.48 (every proposal -$0.69). Bear trades are a proven loser. The cheaper buy did not help, and exits
  were no better than luck.
- **The last test (`last-research.js`, `npm run research`; the previous tests are `npm run research:final3`):** the learning bot plus
  RSI divergence (1h, timed on 15m, both swings at the same candles), limit orders (0.25 ATR better, 4 h, must trade through)
  and monthly removal of plays and indicators with a proven loss, using closed trades only. Same pass rule. Two bots decide, both
  trading bull, bear and sideways (the user does NOT want a bull-only bot): one enters with limit orders, one decides every
  entry on 15m (1h picks the coin, then dip, turn, stop under the dip). The table of entry filters beside it gives leads only: with ten lines, one looks good by luck.
- **Removing losers after seeing them always flatters.** On worthless random trades it turned -$0.69 into +$0.23 on the same
  years and changed nothing on new ones. Those lines are labelled "flattering" and never decide.
- **Lost in both years (23 Dec research):** sideways longs, bear trend shorts, breakout longs, momentum both ways, bull pullbacks,
  bear liquidity-trap shorts. The live bots have not been changed for this yet.
- **`REMOVED_SIGNALS` (live):** the scoring never read `SIGNAL_WEIGHTS`, so the June "kill list" (weight 0.0) removed nothing for
  six months. This list does. It also drops `ribbon-h4-align-*` (counted the same fact twice, the user's idea against inflated
  scores of 7+) and `4h-obv-div-bull` (bad in June, 2025 and 2026). Any older note saying "zeroed" was not true in practice.
- **Result of the last test (24 Dec, 00:04 UTC): STOP.** Limit orders +$0.09 a trade (2025 +$0.51, 2026 -$0.19; about +$370 in
  total with $1,000 a trade), 15m entries -$0.82 (about -$1,970). Proven losses: bear trades, RSI divergence alone on 1h and on
  15m, scores of 7+ with 15m entries. Limit orders and the monthly removal leaned better, not proven.
- **After that the user asked for one more version (`simple-research.js`, `npm run research`; the last test is `npm run research:last`):**
  limit orders only, no RSI divergence, no scores of 7+, where the order waits learned monthly from closed
  trades (0.25 / 0.5 / 1 ATR, nearest support or resistance, 24h VWAP; the last two added after PR 86 was merged). It was chosen
  AFTER seeing 2025 and 2026, so even PASSED is weak evidence. PR after 87 adds "let winners run" (`pos.runner` in
  `bot/exits.js`, research only): the live final target `pos.tp` (nearest resistance, else 4 ATR) closes the WHOLE trade, so the
  5.5 ATR TP3 is almost never reached and TP1/TP2 are skipped when resistance is near. Partials are 30% of what is LEFT. Nothing goes live from it without a pass. Note that the live bots
  do not have the learning model; without it the same limit orders earned +$0.13 bull, -$1.23 bear, +$0.04 sideways.
- 5m entries are not tested: no 5m history is stored. Only worth downloading if the 15m entry shows something.

---

## Known Issues & History

### Reverted (tried, validated as harmful, removed — do NOT rebuild)
- **Structure-aware chandelier trailing exit (June 2026).** A 15m chandelier + swing-S/R trail (engage at +1 ATR; trail to `peak − 2.5×ATR` or just beyond nearest swing S/R) to lock profit earlier and cut losers on structure breaks. The walk-forward A/B (trail OFF vs ON, 6mo, 5 folds) **rejected it** out-of-sample: OFF beat ON on every metric and all 5 folds — OOS EV **$8.64 vs $4.36**, PF **1.80 vs 1.47**, WR 50.9% vs 47.9%. It clips the TP2/TP3 fat tail and churns into more low-quality re-entries (1661→1918 trades); live would be worse (live trails on 15m, even more active). **Removed entirely** from `exits.js`/`runner.js`/`backtest.js`/`config.js` (PR #64); the existing post-TP2 graduated trail is what runs. The harness working as designed. If revisited, start a fresh hypothesis and judge it OOS — don't tune this one to rescue it.

### Fixed
- **Postgres restarts crashed the bot; no retry, no pool error handler (Sept 2026).** Runner logs 2026-09-01 08:47 showed `[task-runner] the database system is in recovery mode` — the fast-scan died before printing `=== BOT RUN ===`, then sat 3.5 min before `Stopping Container`. Postgres SQLSTATE **57P03** = the server is replaying WAL after a restart and refuses new connections for ~10-60s. Four separate defects turned that blip into a crashed deployment: (1) **no `pool.on("error")` listener in `db.js`** — when PG restarts, every idle socket in the pool errors, and an unhandled `'error'` event on an EventEmitter **kills the Node process outright**; `try/catch` around queries cannot catch it, so the always-on server just vanished; (2) **zero retry on any DB call** — a single transient error lost the entire run; (3) `task-runner.js` exited **1** on a DB blip, so Railway burned `restartPolicyMaxRetries: 3` and flagged the cron deployment **CRASHED** (the alert emails); (4) `closeDb()` awaited an unbounded `pool.end()`, which never settles when a client is wedged on a dead socket — that is the 3.5-min limbo. **Fix (`db.js`, `task-runner.js`, `server.js`):** added `pool.on("error")`; `isTransientDbError()` (57P01/02/03, 53300, 08xxx, ECONNRESET/ETIMEDOUT/EPIPE + message match) and `withDbRetry()` with exponential backoff (~38s total, tunable via `DB_RETRY_ATTEMPTS`/`DB_RETRY_BASE_MS`) wrapping `initDb` and both `pool.connect()` sites; transaction **bodies deliberately not retried** (trade inserts aren't idempotent — `_pendingTrades` stays buffered for the next run); advisory-unlock failures no longer mask the real error from inside `finally`; `closeDb()` bounded to 5s. Also `/health` now calls new `pingDb()` instead of `initDb()` — `initDb` short-circuits on its `initialized` flag, so after the first success it **stopped touching Postgres and reported `database: "connected"` for a DB that had been dead for hours**. Transient DB failure now exits **0** on the cron runner (next tick retries) while real bugs still exit 1. **Still open:** *why* Railway PG restarts so often — check `pg_postmaster_start_time()`, DB size and dead-tuple bloat on `bot_state` (one row rewritten every ~2-5 min by two services is a TOAST/autovacuum bloat generator).
- **Runner wedged forever mid-run — no timeout on ANY external call (July 2026).** At 2026-07-02 06:05 UTC the fast-scan runner printed `=== BOT RUN ===` and then produced no output for 8+ hours; every subsequent 5-min cron tick logged only `Starting Container` (Railway emailed a crash alert). Root cause: **no HTTP call anywhere in the codebase had a timeout/AbortSignal** — a single stalled request (most likely one of the dozens of OKX `fetch`es per run) never settled its `await`, so the process never logged, never exited, and Railway's `ON_FAILURE` restart never fired (the process didn't fail — it just sat there). The `try/catch` wrappers don't help: a hang never throws. The main server had the same latent bug worse: `scheduler.running` stays `true` forever after one hung run, every tick skips with "previous bot run still active," and `/health` keeps passing so Railway never restarts it. **Fix (three layers):** (1) `AbortSignal.timeout()` on every external fetch — OKX/market-data (15s), CryptoPanic + LunarCrush (15s), Telegram (15s), Anthropic (120s, lands in the existing fail-safe reject-all path), okxGet/okxPost (15s); (2) Postgres `Pool` timeouts in `db.js` (`connectionTimeoutMillis` 15s, `statement_timeout` 60s, `keepAlive`) — `pool.connect()` was also infinite; (3) hard watchdogs: `task-runner.js` force-exits code 2 after 10 min (`TASK_WATCHDOG_MINUTES`), `server.js` exits after a 12-min run (`RUN_WATCHDOG_MINUTES`) with a Telegram alert so Railway's ON_FAILURE restart releases the pool connections and advisory lock. `bot/market-data.js`, `bot/claude.js`, `bot/telegram.js`, `bot/exchange.js`, `db.js`, `task-runner.js`, `server.js`.
- **Decay fallback immortalized poisoned stats → bot frozen risk-off for days (the BIG one)** — every de-poison this session (signal-WR effN, Kelly, setup decision) relies on a 10-day time-decay (`tradeDecayWeight` in `adaptation.js`, `setupDecayWeight` in `stats.js`) that down-weights old trades by `closedAt`. But both had `if (!Number.isFinite(closedMs)) return 1; // undated legacy trades: full weight` — and the **old contaminated trades carry no `closedAt` in their stored `raw`**, so they hit that fallback and got **full weight forever**. Since the bot had opened ~0 trades for weeks, the whole windowed sample *was* those undated trades → **`eff == raw n` for every signal** (the smoking gun: `ema-ribbon-bear 21%WR n=24 eff=24`, `mild-trend 22% n=32 eff=32`…). So "thin" never fired, Claude trusted the stale 21% bear-WRs and **AUTO-REJECTED every bear short** (106 rejections / 0 trades over ~4 days), and the deadlock was self-sustaining (can't refresh stats without trading, can't trade until stats refresh). **Fix:** fall back to `openedAt`, and treat a truly undated trade as **stale (weight 0.05 ≈ 43 days old), NOT fresh** — undated = legacy = old = should fade. Now the poison decays → signals go `thin` → Claude judges bear shorts on confluence → trades flow → stats self-heal. `bot/adaptation.js`, `bot/stats.js`. Tests: `tests/setup-stats-recency.test.js`. **CRITICAL FOLLOW-ON (the reason deploying the decay fix alone didn't unfreeze the bot):** `signalStats` (the per-signal `effN`/`decWinRate` Claude reads) is **stored in the Postgres blob and was recomputed ONLY inside `closePosition`/`executePartialClose`** (`updateDynamicWeights` was called nowhere else). So in a no-trade deadlock *nothing closed* → `signalStats.effN` never recomputed → it stayed frozen at the stale pre-fix value (`eff==n`) even after the decay fix deployed, so Claude kept auto-rejecting and the freeze persisted (constant `eff=24` across days = the tell — a live recompute would drift down with wall-time). **Fix:** call `updateDynamicWeights(state)` once **per run** at the end of `checkAllExits` (`bot/runner.js`) so `effN`/`decWinRate` (and `dynamicWeights`) refresh every cycle with current time — the decay progresses even while idle, stale signals fade to `thin`, and the freeze self-breaks. Verified: `signalStats` was the *only* approval-gating stat that was stored-and-only-refreshed-on-close; `getApprovalStats`/`getSetupStatsRecent`/Kelly/setup-decision all recompute live from `state.trades` each prompt/entry. Test: `tests/adaptation.test.js` (undated trades → `effN`<15 through `updateDynamicWeights`). **NOTE:** the `[DRIFT WARNING]` line (PF/WR/Expectancy/Drawdown) is **display-only** — it does NOT gate entries; the only drawdown gates are the 15% hard cap and the 4% mid-run/daily halts (which only fire on actual recent SL losses). The freeze was this decay bug, not drawdown.
- **Daily Telegram summary spam** — `maybeSendDailySummary` used an in-memory date variable that reset on every Railway restart, sending a new summary each time. Fixed by removing the daily summary entirely (user only wants weekly report). `server.js`.
- **Stop-loss same-run re-entry churn** — After a stop-loss, the symbol was immediately re-eligible for entry in the same 15-min cycle. Fixed by building `slThisRun` set from `_pendingTrades` and excluding those symbols from `tradeable` filter. `bot/runner.js`.
- **Claude error detection swallowing real errors** — `invalid_request_error` was being caught as a budget-limit signal, causing silent fallback to auto-mode for ANY 400 error (wrong model, bad request format, etc.). Now only actual spend-limit messages trigger `CLAUDE_LIMIT_FALLBACK`. `bot/claude.js`.
- **Duplicate bot instances** — `superduperbot-runner` was running `npm start` (full server) instead of `npm run task:fast-scan`, causing two complete bot instances scanning and trading simultaneously. **Root cause:** the shared root `railway.json` hardcodes `startCommand: "npm start"`, which overrode the runner's dashboard setting. **Final fix:** dedicated `railway-runner.json` + point the runner's Railway config-file path at it (see Railway Services Architecture above). Earlier dashboard-only changes kept getting overridden by `railway.json`.
- **Symbol rotation dead — always scanning same top-60** — After the 3-phase rotation was removed, `phaseScan` was always called with `(startFrac=0, endFrac=1.0)`, making `effectiveStart=0` every run. In sideways regime where all top-60 symbols are in BB compression, this produced zero candidates indefinitely. Fixed by tracking `state.scanBatchOffset` in Postgres and advancing it by `maxSymbolsPerRun` each call. Both services share the offset and interleave coverage. `bot/runner.js`.
- **Race condition between services** — Main bot and fast-scan runner shared Postgres state with no coordination. Fixed by adding `withBotLock` (Postgres advisory lock) in `db.js`, wrapping every `runBot` call. `db.js`, `bot/deps.js`.
- **Tranche fills not notified** — T2/T3 scale-ins were only console-logged, never sent to Telegram. Fixed by threading `notifyTrade` into `checkTranches` and adding a `TRANCHE` message type. `bot/execution.js`, `bot/telegram.js`, `bot/runner.js`.
- **Claude approval outage (assistant-message prefill)** — `callClaudeBudgeted` ended requests with an assistant prefill to force JSON; the current model rejects prefill, so every approval call 400'd and the bot ran on auto-approval only. Fixed by removing the prefill, steering JSON via the system prompt, and parsing with `extractJsonObject`. `bot/claude.js`. (See Claude API Configuration above.)
- **MR candidates reached Claude with indicators blanked → "missing data" rejections** — `scoreSidewaysMeanReversion` (`bot/entry-improvements.js`) *receives* `rsiVal`/`fisherVal`/`adxResult`/`obvDiv` but **omitted them from its return object** (the main `scoreFromData` path includes them — this gap was MR-specific). So every MR candidate hit `buildValidationSection` showing `RSI: ? | Fisher: ? | ADX: ?`, and Claude rejected citing *"critical technical indicators are missing (RSI, Fisher, ADX all undefined)"* — even on an 8.1-score candidate where `mr-rsi-extreme-low` had obviously fired. **This became the dominant approval bottleneck once recalibration v2 stopped the WR-based rejections** — live (06-22→24) it was **39 of 83 rejections (47%)**. Fixed by adding `rsiVal, fisherVal, adxResult, obvDiv` to both MR return objects (the indicators are already function params). Test: `tests/entry-improvements.test.js` ("carries indicator fields for the Claude prompt"). **Watch after deploy:** MR rejections citing "indicators missing/undefined" should disappear; Claude judges MR setups on real RSI/Fisher/ADX values.
- **Claude batch fail-open on truncated JSON** — `claudeBatchAnalysis` (`coin-memory.js`) capped the approval call at **1200 `max_tokens`**. The batch response carries news + one validation (with a prose reason) per candidate + per-symbol journals, which **truncated mid-JSON** on busy runs (`[CLAUDE BATCH] JSON parse failed: unparseable {...`). The parse failure fell through to `fallbackResult`, which **auto-approves any score≥5 candidate** — silently bypassing the Claude gate despite `REQUIRE_CLAUDE_APPROVAL` (observed live: STABLE score 7.55 opened via `Claude approved: auto-fallback`). **Fix (two parts):** (1) raised batch `max_tokens` 1200 → **4000** so the response isn't truncated; (2) on parse failure **or** any API/budget error mid-run, **reject all candidates** (`rejectAllResult`, reasons `claude-parse-failed` / `claude-error`) instead of auto-approving — an unparseable response is not a verdict and must not open positions. The no-API-key degraded mode (`fallbackResult`, auto-approve ≥5) is unchanged. `coin-memory.js`. **Caveat:** the pace-throttle in `callClaudeBudgeted` still caps `maxTokens` to 300 when spend >1.2× pace — harmless now (spend ~$4/$40) but would force batch rejection (fail-safe, no entries) if overpacing ever triggers.

### Active / Ongoing
- **Edge collapse is real, not contamination (RESOLVED diagnosis → MR pivot).** The drift warning turned out to be genuine overfitting, not just the duplicate-instance period. The first clean post-fix sample (50 trades, healthy since 2026-06-10) was **WR 34% / PF 0.59 / −$340**, with the score showing no separating power (winners 5.33 vs losers 5.27). Pruning old contaminated trades was investigated and **rejected** — the cleanest data is still net-negative. Response: the four Edge-Recovery gates + MR pivot (see "Edge-Recovery Gates" above). **Watch:** trade frequency drops hard (MR is rare); re-run `analyze-trades.js` after ~100-150 clean MR-era trades to confirm the MR edge holds and re-do the signal-lift kill-list on firmer ground.
- **Monitoring after MR-pivot deploy** — confirm scan logs show `mr-primary-mode` rejections (non-MR setups held back), `momentum-disabled`, `shorts-bear-only`, and that surviving entries are MR or Claude-approved. Note: with `REQUIRE_CLAUDE_APPROVAL`, the **fast-scan runner only opens `claude-cached` entries** and the bot stops opening new entries when Claude budget ≥90% (fail-safe).
- **Monitoring after PR #58 deploy (merged 2026-06-20)** — two fixes to confirm in logs:
  1. **Claude batch fail-open fix** (`coin-memory.js`): `[CLAUDE BATCH] JSON parse failed` should disappear, and there should be **no more `Claude approved: auto-fallback`** on parseable runs. If parse failures *do* recur, candidates now reject with `claude-parse-failed` / `claude-error` (fail-safe, no silent auto-approval) — investigate the batch size / response length rather than letting it ride.
  2. **MR stop-distance gate** (`scoring.js`, `MR_MIN_STOP_DISTANCE_PCT = 0.008`): `mr-stop-too-tight` rejections should appear for ultra-compressed-ATR coins (the RLS failure mode) while normally-volatile MR setups (ATOM-class) still pass. **Risk:** if MR frequency drops too hard (back toward zero-trades), the 0.8% floor is the single knob to lower in `config.js`. Re-check after ~20-30 MR-era runs; the loss that motivated it (RLS) was a low-*priced* coin, NOT illiquid ($272M/24h) — the gate is liquidity-agnostic by design.
- **Monitoring after PR #71 deploy (July 2026)** — three entry-flow fixes (see "Entry-Flow Fixes" above):
  1. **EMA distance threshold**: `ema-distance-block` rejections should drop for trend/breakout setups in bull (threshold raised 1.8→3.0× for non-MR). MR setups still blocked at 1.8×.
  2. **Pre-filter before Claude**: `Pre-filtered before Claude:` log lines should appear for structurally blocked candidates — confirms budget savings. No more `Entry blocked: ema-distance-block` *after* a Claude approval.
  3. **Confluence override MR-only**: `[CONFLUENCE OVERRIDE]` should only fire for `mean-reversion` setups. Trend/LT/breakout rejections by Claude should stand.
- **SLX-USDT-SWAP / IRYS-USDT-SWAP partial candles** — These symbols consistently return fewer candles than requested (SLX: 56/200 on 4H, IRYS: 85/200 on 4H). New listings with limited history. Bot skips them correctly but they appear as noise in logs.
- **`superduperbot-premarket` service** — Still running on schedule but does nothing (disabled in code). Wastes a Railway service slot — consider deleting it.

### Recently Fixed (June 2026 session)
- **Mid-run drawdown halt froze the bot** — the −1.5% net-PnL threshold halted all entries after one or two stop-losses (~$165 on $11k), firing 78+ consecutive runs. Raised to −4.0% and aligned the daily gross-loss gate (`risk-gates.js`) from 3% → 4%. Added a **high-conviction override** (`HIGH_CONVICTION_OVERRIDE = 6`): on a halt day, score ≥ 6 setups still get through. Both halts reset at 00:00 UTC. `runner-utils.js`, `runner.js`, `risk-gates.js`.
- **Claude API errors / prefill outage** — resolved (see Claude API Configuration). Post-fix Claude spend ticks up and `[CLAUDE BATCH]` succeeds.
- **Rotation wrap-around double-scan** — when the symbol universe was smaller than one scan window the wrap-around double-scored symbols (test-only impact at ~245 live symbols). Fixed to scan the whole universe once when `total <= maxSymbolsPerRun`. `runner.js`.
- **Signal overfitting pass (June 2026 — PR #54)** — four improvements to reduce in-sample bias and per-regime quality:
  1. **Kill-list zeroed** (`bot/config.js` → `SIGNAL_WEIGHTS`) — 6 signals with confirmed negative live lift set to 0.0: `macd-cross-up` / `macd-cross-down` (lift −$62.58, dominant bleeder), `OBV-bull-div` / `OBV-bear-div` (negative lift n=22/36), `stochrsi-oversold` (0% WR), `ribbon-expansion-bear` (0% WR). Zeroing is permanent (not adapted away) because `adaptation.js` only modifies positive-weight signals.
  2. **Regime-conditional signal multipliers** (`bot/config.js` → `REGIME_SIGNAL_MULTIPLIERS`) — applied multiplicatively on top of dynamic weights in `getSignalMultiplier()`. Bull boosts trend signals and dampens bear signals; bear regime the reverse; sideways boosts MR/oscillator signals and dampens trend. Derived from out-of-sample lift analysis.
  3. **Dynamic weight drift cap** (`bot/scoring.js` → `getSignalMultiplier`) — combined multiplier (dynamic × regime) capped at 0.6–1.4× base weight. Prevents `adaptation.js` from amplifying any signal beyond 40% above or below its calibrated baseline, limiting adaptive overfitting.
  4. **Four new indicators** (`bot/indicators.js`) integrated into `scoring.js`:
     - `atrPercentile` — where current ATR sits in its 120-period distribution; gates trend entries when market is compressed (<20th pct): `atr-compressed` reduces score ×0.75.
     - `weeklyPivots` — classic floor-trader P/R1/S1/R2/S2 from prior week; adds `near-weekly-S1`/`near-weekly-R1`/`weekly-PP-support`/`weekly-PP-resistance` signals.
     - `volumeDelta` — net buy-vs-sell pressure; adds `vol-delta-bull`/`vol-delta-bear` when strong directional pressure aligns with regime.
     - `anchoredVWAP` — VWAP anchored to range extremes (lowest low = bullAVWAP, highest high = bearAVWAP); adds `anchored-vwap-support`/`anchored-vwap-resistance` signals.
  5. **15m bull trend gate** (`bot/scoring.js` → `confirm15mBullTrend`, `bot/runner-utils.js` → `applyBullTrend15m`, `bot/runner.js` → phaseScan) — mirrors the existing `confirm15mBearShort` gate for bear shorts. For bull-regime non-MR longs, fetches 15m candles and checks EMA21 hold, bull engulfing, green cascade, volume expansion. Unconfirmed entries score ×0.85; confirmed entries get size boost to 0.80–1.0 and score bonus `+confidence × 0.25`.
  6. **Per-regime signal lift in `analyze-trades.js`** — after the overall lift table, breaks down lift for each regime independently. Signals marked ⚠ in ALL regimes are true kill candidates; signals bad only in some regimes are handled by `REGIME_SIGNAL_MULTIPLIERS` instead.

---

## Environment Variables (Railway)

Set on the **Superduperbot** service; shared to cron services via Railway variable references:
- `DATABASE_URL` — Postgres connection string
- `ANTHROPIC_API_KEY` — Claude API key (Anthropic console: `sk-ant-api03-pAM...2wAA`)
- `TELEGRAM_BOT_TOKEN` — Telegram bot token
- `TELEGRAM_CHAT_ID` — Telegram chat ID
- `BOT_INTERVAL_MINUTES` — Main bot scan interval (default: 15)
- `DISABLE_BOT_SCHEDULER` — Set `true` to pause the main bot without undeploying
- `PAPER_CASH` — Starting paper balance (default: $10,000)

---

## Useful Endpoints

- `GET /health` — DB connectivity + scheduler status
- `GET /pnl` — Full portfolio snapshot (plain text)
- `GET /run` — Trigger a manual bot run (auth required)
