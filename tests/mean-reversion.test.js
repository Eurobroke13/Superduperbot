/**
 * Sideways / mean-reversion overhaul (Dec 2026): range check, exit plan, fees,
 * BTC shock, open interest, limit entries, and the full queue → fill → exit path.
 */
import assert from "node:assert/strict";
import test from "node:test";

process.env.MR_TRADING = "true"; // paused by default since the Dec 2026 research
process.env.DATABASE_URL = process.env.DATABASE_URL || "postgres://test:test@127.0.0.1:1/test";
const { choppinessIndex } = await import("../bot/indicators.js");
const mr = await import("../bot/mean-reversion.js");
const { openPositionGradual, checkDCA } = await import("../bot/execution.js");
const { barExtremesSinceEntry, checkGraduatedExit, closePosition, executePartialClose } = await import("../bot/exits.js");
const { queueEntry, tickMrLimit } = await import("../bot/entry-policy.js");
const { mrStopTooTight } = await import("../bot/scoring.js");
const { fetchOpenInterestHistory, getApiHealth } = await import("../bot/market-data.js");
const { simulateMrPlan } = await import("../backtest.js");
const { runBot } = await import("../bot/runner.js");

const near = (a, b, eps = 1e-6) => assert.ok(Math.abs(a - b) < eps, `${a} !== ${b}`);
const HOUR = 3600000;
const bar = (o, h, l, c, time = 0) => ({ time, open: o, high: h, low: l, close: c, volume: 1000 });

/** Oscillates 95–105 and ends at the bottom. */
function rangeCandles(n = 80) {
  return Array.from({ length: n }, (_, i) => {
    const mid = 100 + 5 * Math.cos((2 * Math.PI * (i - (n - 1))) / 16 + Math.PI);
    return bar(mid, mid + 0.8, mid - 0.8, mid + 0.1, Date.now() - (n - i) * HOUR);
  });
}
const trendCandles = (n = 80, step = -0.5) =>
  Array.from({ length: n }, (_, i) => bar(200 + i * step, 200.3 + i * step, 199.7 + i * step, 200 + i * step));

function candidate(over = {}) {
  return {
    symbol: "AAA-USDT-SWAP", signal: "long", setupType: "mean-reversion", approvalType: "claude",
    price: 100, sl: 98.8, tp: 101.5, atrVal: 1, atrPct: 0.01, riskReward: 1.25, score: 5.5,
    reasons: ["mr-a", "mr-b", "mr-c"], positionSizeMultiplier: 0.65,
    mrRange: { low: 99.7, high: 104.25, height: 4.55 }, ...over
  };
}
const freshState = () => ({ cash: 10000, positions: {}, trades: [], cooldowns: {}, lastRegime: { label: "sideways" } });

// ── Range check ──────────────────────────────────────────────────────────────

test("choppinessIndex: high for a range, low for a straight line, null without data", () => {
  const f = (cs) => choppinessIndex(cs.map(c => c.high), cs.map(c => c.low), cs.map(c => c.close), 24);
  assert.ok(f(rangeCandles()) > mr.CHOP_MIN);
  assert.ok(f(trendCandles(80, -5)) < 20);
  assert.equal(choppinessIndex([1], [1], [1], 14), null);
});

test("range check passes a real range and rejects a trend and a one-sided edge", () => {
  const good = mr.analyzeRange(rangeCandles());
  assert.ok(good.touchesHigh >= 2 && good.touchesLow >= 2);
  assert.equal(mr.checkCoinRange(good).ok, true);
  assert.equal(mr.checkCoinRange(mr.analyzeRange(trendCandles())).ok, false);
  assert.equal(mr.checkCoinRange({ chop: 60, touchesHigh: 1, touchesLow: 5 }).reason, "mr-no-range");
  assert.equal(mr.checkCoinRange({ chop: 30, touchesHigh: 5, touchesLow: 5 }).reason, "mr-coin-trending");
  assert.equal(mr.checkCoinRange(null).ok, true, "no data fails open");
});

test("range check rejects a fresh breakdown out of an otherwise good range", () => {
  const cs = rangeCandles();
  cs.push(bar(94, 94, 84, 85), bar(85, 85, 80, 81));
  assert.equal(mr.checkCoinRange(mr.analyzeRange(cs)).ok, false);
});

test("staying at the edge is one touch, not many", () => {
  const cs = [...Array(30).fill(bar(105, 106, 104, 105)), ...Array(30).fill(bar(95, 96, 94, 95))];
  const r = mr.analyzeRange(cs);
  assert.equal(r.touchesHigh, 1);
  assert.equal(r.touchesLow, 1);
});

// ── Stop floor ───────────────────────────────────────────────────────────────

test("stop floor uses the 1.2 ATR stop MR really places", () => {
  assert.equal(mrStopTooTight(0.0050), true, "0.6% stop — the old 2.0 ATR test let this through");
  assert.equal(mrStopTooTight(0.0070), false);
});

// ── Single entry, sizing, fees ───────────────────────────────────────────────

test("MR opens in one go, sized by its multiplier, and never adds", async () => {
  const state = freshState();
  assert.equal(openPositionGradual(candidate(), state).opened, true);
  const pos = state.positions["AAA-USDT-SWAP"];
  near(pos.notional, 650);                 // 10% cap × 0.65, all at once
  near(pos.size, 6.5 * pos.leverage);
  near(state.cash, 10000 - 650 - pos.size * 100 * 0.0005);
  const before = { size: pos.size, sl: pos.sl };
  pos.openedAt = new Date(Date.now() - 5 * HOUR).toISOString();
  await checkDCA(pos, 99, state, null, { _fetchCandles: async () => assert.fail("DCA must not run") });
  assert.deepEqual({ size: pos.size, sl: pos.sl }, before);
});

test("half size really is half size for MR", () => {
  const state = freshState();
  openPositionGradual(candidate({ overrideSizeMult: 0.5 }), state);
  near(state.positions["AAA-USDT-SWAP"].notional, 325);
});

test("other setups open with two thirds and keep the rest for one cheaper buy", () => {
  const state = freshState();
  openPositionGradual(candidate({ setupType: "trend" }), state);
  const pos = state.positions["AAA-USDT-SWAP"];
  near(pos.notional, 1000 * 2 / 3);
  assert.equal(pos.mrPlan, undefined);
  assert.equal(pos.singleEntry, false);
});

test("limit fills pay the maker fee, market fills the taker fee", () => {
  const a = freshState(); const b = freshState();
  openPositionGradual(candidate(), a);
  openPositionGradual(candidate({ entryType: "limit" }), b);
  near(a.positions["AAA-USDT-SWAP"].entryFees / b.positions["AAA-USDT-SWAP"].entryFees, 2.5);
});

test("cash and booked PnL agree to the cent over partial + full close", () => {
  const state = freshState();
  openPositionGradual(candidate(), state);
  const pos = state.positions["AAA-USDT-SWAP"];
  executePartialClose(pos.symbol, 101.5, 0.65, "mr-mean", pos, state, { liquidity: "maker" });
  closePosition(pos.symbol, 100.1, "stop-loss", pos, state, null, {});
  near(state.cash - 10000, state.trades.reduce((s, t) => s + t.pnl, 0), 1e-4);
  assert.ok(state.trades.every(t => t.fees > 0 && t.pnl < t.grossPnl));
});

test("averaging down keeps cash and PnL in agreement too", async () => {
  const state = freshState();
  openPositionGradual(candidate({ setupType: "trend" }), state);
  const pos = state.positions["AAA-USDT-SWAP"];
  pos.openedAt = new Date(Date.now() - 2 * HOUR).toISOString();
  const up = Array.from({ length: 100 }, (_, i) => { const p = 80 + i * 0.2 + 0.4 * Math.sin(i); return { open: p, high: p + 0.3, low: p - 0.3, close: p, volume: 1000 }; });
  await checkDCA(pos, 100 - pos.atrVal, state, null, { _fetchCandles: async () => up });
  assert.equal(pos.dcaApplied, true);
  closePosition(pos.symbol, 103, "take-profit-full", pos, state, null, {});
  near(state.cash - 10000, state.trades[0].pnl, 1e-4);
});

test("entry is refused when price has already run to the mean", () => {
  const r = openPositionGradual(candidate({ price: 101.2, sl: 100 }), freshState());
  assert.equal(r.reason, "mr-target-too-close");
});

// ── Exit plan ────────────────────────────────────────────────────────────────

function opened(over = {}) {
  const state = freshState();
  openPositionGradual(candidate(over), state);
  return state.positions["AAA-USDT-SWAP"];
}

test("sells 65% at the mean, protects the rest at breakeven after fees, then far side", () => {
  const pos = opened();
  near(pos.mrPlan.farTarget, 104);
  const a = checkGraduatedExit(pos, 101.4, 101.6, 101, 1);
  assert.deepEqual(a.partialCloses, [{ pct: 0.65, reason: "mr-mean", fillPrice: 101.5, liquidity: "maker" }]);
  near(pos.sl, 100.1);
  assert.equal(checkGraduatedExit(pos, 102.9, 103, 102.5, 1).exit, false, "no tight trail clipping the runner");
  const b = checkGraduatedExit(pos, 104.3, 104.4, 103, 1);
  assert.equal(b.reason, "mr-far-target");
  near(b.fillPrice, 104);
});

test("exit plan mirrors for shorts", () => {
  const pos = opened({ signal: "short", sl: 101.2, tp: 98.5, mrRange: { low: 95.75, high: 100.3 } });
  near(pos.mrPlan.farTarget, 96);
  assert.equal(checkGraduatedExit(pos, 98.6, 99, 98.4, 1).partial, true);
  near(pos.sl, 99.9);
  assert.equal(checkGraduatedExit(pos, 95.9, 97, 95.8, 1).reason, "mr-far-target");
});

test("closes everything at the mean when the far side is not worth waiting for", () => {
  const pos = opened({ mrRange: { low: 99.7, high: 102 } });
  assert.equal(pos.mrPlan.farTarget, null);
  assert.equal(checkGraduatedExit(pos, 101.6, 101.7, 101, 1).reason, "mr-mean-target");
});

test("stop beats target inside one bar, and fills at the worse price", () => {
  const pos = opened();
  const r = checkGraduatedExit(pos, 98.5, 102, 98.4, 1);
  assert.equal(r.reason, "stop-loss");
  near(r.fillPrice, 98.5);
  near(checkGraduatedExit(opened(), 99.5, 99.6, 98.4, 1).fillPrice, 98.8);
});

test("runner is given 24h, an un-triggered trade 8h", () => {
  const pos = opened();
  pos.openedAt = new Date(Date.now() - 9 * HOUR).toISOString();
  assert.equal(checkGraduatedExit(pos, 100.2, 100.3, 100, 1).reason, "mr-time-expired");
  pos.mrPlan.meanHit = true;
  assert.equal(checkGraduatedExit(pos, 101, 101, 101, 1).exit, false);
  pos.openedAt = new Date(Date.now() - 25 * HOUR).toISOString();
  assert.equal(checkGraduatedExit(pos, 101, 101, 101, 1).reason, "mr-runner-expired");
});

test("wicks from before the entry, an add or a stop move are ignored", () => {
  const t = Date.now();
  const b = { time: t - 60000, high: 110, low: 90 };
  const at = (ms) => new Date(ms).toISOString();
  assert.deepEqual(barExtremesSinceEntry({ openedAt: at(t) }, b, 100), { high: 100, low: 100 });
  assert.deepEqual(barExtremesSinceEntry({ openedAt: at(t - 120000) }, b, 100), { high: 110, low: 90 });
  assert.deepEqual(barExtremesSinceEntry({ openedAt: at(t - 120000), lastAddAt: at(t) }, b, 100), { high: 100, low: 100 });
  assert.deepEqual(barExtremesSinceEntry({ openedAt: at(t - 120000), stopMovedAt: at(t) }, b, 100), { high: 100, low: 100 });
});

test("PR #76 repair: bar extremes are recorded but no longer move the trailing stop", () => {
  const pos = {
    symbol: "X", direction: "long", setupType: "trend", entryPrice: 100, sl: 90, atrVal: 2, size: 1, notional: 100,
    leverage: 1, openedAt: new Date().toISOString(), maxFavorable: 100
  };
  checkGraduatedExit(pos, 101, 103.5, 98, 2);
  assert.equal(pos.maxFavorable, 101);
  const state = { ...freshState(), positions: { X: pos } };
  closePosition("X", 101, "test", pos, state, null, {});
  near(state.trades[0].mfePct, 3.5);
  near(state.trades[0].maePct, -2);
});

test("backtest uses the same exit plan", () => {
  const pos = { direction: "long", entryPrice: 100, size: 10, sl: 98.8, atrVal: 1, mrPlan: { meanTarget: 101.5, meanPct: 0.65, farTarget: 104, meanHit: false } };
  const r = simulateMrPlan(pos, [bar(100, 101.6, 99.5, 101.4), bar(101.4, 104.2, 101, 104)]);
  assert.equal(r.exitReason, "mr-far-target");
  near(r.pnl, 1.5 * 6.5 + 4 * 3.5);
  assert.equal(pos.sl, 98.8, "input not mutated");
});

// ── BTC shock ────────────────────────────────────────────────────────────────

const btc15 = (tail = []) => [...Array.from({ length: 40 }, () => bar(100000, 100100, 99900, 100000)), ...tail];
const calm = bar(100000, 100100, 99900, 100000);

test("BTC shock: fires on an outsized move, for an hour, and not on a calm tape", () => {
  const crash = bar(100000, 100000, 98800, 99000);
  const after = bar(99000, 99100, 98900, 99000);
  assert.equal(mr.detectBtcShock(btc15([calm, calm, calm, calm])).shock, false);
  assert.equal(mr.detectBtcShock(btc15([calm, calm, calm, crash])).shock, true);
  assert.equal(mr.detectBtcShock(btc15([crash, after, after, after])).shock, true);
  assert.equal(mr.detectBtcShock(btc15([crash, after, after, after, after])).shock, false);
  assert.equal(mr.detectBtcShock(null).shock, false, "no data fails open");
});

// ── Open interest ────────────────────────────────────────────────────────────

test("open interest: rising blocks, falling tags, both sides, neutral otherwise", () => {
  const oi = (last) => [100, 100, 100, 100, 100, last].map((v, i) => ({ time: i, oi: v }));
  const from = (p) => Array.from({ length: 10 }, () => bar(p, p, p, p));
  const act = (c, last, prev) => mr.assessOpenInterest(c, oi(last), from(prev)).action;
  assert.equal(act(candidate(), 104, 102), "block");
  assert.equal(act(candidate(), 97, 102), "flush");
  assert.equal(act(candidate(), 104, 100.1), "neutral", "price did not move into the entry");
  assert.equal(act(candidate({ signal: "short" }), 104, 98), "block");
  assert.equal(mr.assessOpenInterest(candidate(), null, from(102)).action, "neutral");
});

test("open interest fetch parses OKX rows and never trips the scan circuit breaker", async () => {
  const real = globalThis.fetch;
  try {
    globalThis.fetch = async () => ({ ok: true, json: async () => ({ data: [["2000", "50", "1", "1"], ["1000", "40", "1", "1"]] }) });
    assert.deepEqual(await fetchOpenInterestHistory("A"), [{ time: 1000, oi: 40 }, { time: 2000, oi: 50 }]);
    const before = getApiHealth().totalFailures;
    globalThis.fetch = async () => { throw new Error("down"); };
    for (let i = 0; i < 6; i++) assert.equal(await fetchOpenInterestHistory("A"), null);
    assert.equal(getApiHealth().totalFailures, before);
    assert.equal(getApiHealth().tripped, false);
  } finally { globalThis.fetch = real; }
});

// ── Limit orders ─────────────────────────────────────────────────────────────

test("limit rests at the range edge within 0.1–0.5 ATR", () => {
  near(mr.mrLimitPrice("long", 100, 1, { low: 99.7, high: 105 }), 99.7);
  near(mr.mrLimitPrice("long", 100, 1, { low: 97, high: 105 }), 99.5);
  near(mr.mrLimitPrice("long", 100, 1, { low: 100.2, high: 105 }), 99.9);
  near(mr.mrLimitPrice("short", 100, 1, { low: 95, high: 100.3 }), 100.3);
});

test("queued MR limit: mean stays put, stop keeps its distance, no candles stored", () => {
  const state = freshState();
  const r = queueEntry(candidate({ _candles1h: rangeCandles() }), state, { "AAA-USDT-SWAP": 100 });
  assert.equal(r.action, "queued-limit");
  const c = state.pendingLimits["AAA-USDT-SWAP"].candidate;
  near(c.price, 99.7); near(c.sl, 98.5); near(c.tp, 101.5);
  assert.equal(c._candles1h, undefined);
});

test("limit fill: needs trade-through after placement; expiry and abort cancel", () => {
  const S = "AAA-USDT-SWAP";
  const place = () => { const s = freshState(); queueEntry(candidate(), s, { [S]: 100 }); return s; };
  const old = [{ ...bar(100, 100, 90, 100), time: Date.now() - 600000 }];
  const later = [{ ...bar(100, 100, 99.6, 100), time: Date.now() + 1000 }];
  assert.equal(tickMrLimit(place(), S, { candles: old, livePrice: 100 }).action, "wait", "older wick is not a fill");
  assert.equal(tickMrLimit(place(), S, { candles: old, livePrice: 99.7 }).action, "wait", "a touch is not a fill");
  assert.equal(tickMrLimit(place(), S, { candles: later, livePrice: 100 }).action, "fill");
  assert.equal(tickMrLimit(place(), S, { candles: old, livePrice: 100, now: Date.now() + 61 * 60000 }).reason, "not-filled-in-time");
  assert.equal(tickMrLimit(place(), S, { candles: later, livePrice: 90, abort: "btc-shock" }).action, "cancel");
});

test("off-switches restore market entry", () => {
  process.env.MR_LIMIT_ENTRIES = "false";
  try {
    assert.equal(queueEntry(candidate(), freshState(), { "AAA-USDT-SWAP": 100 }).action, "enter-market");
  } finally { delete process.env.MR_LIMIT_ENTRIES; }
});

// ── Whole path through runBot ────────────────────────────────────────────────

const SYM = "AAA-USDT-SWAP";
// 50 old, neutral trades: the learning phase is over, so Claude decides again.
const past = () => Array.from({ length: 50 }, () => ({ symbol: "OLD", setupType: "old", approvalType: "old", pnl: 0, closedAt: "2026-01-01T00:00:00Z" }));
function world(over = {}) {
  const w = {
    price: 95.5, oi: null, btc: btc15([calm, calm, calm, calm]), messages: [], scored: true, c15: null, ...over
  };
  w.state = {
    cash: 10000, positions: {}, trades: past(), _pendingTrades: [], runCount: 0, tokenUsage: { input: 0, output: 0 },
    lastRegime: { label: "sideways", refreshedAt: new Date().toISOString() }
  };
  w.deps = {
    loadState: async () => w.state, saveState: async () => {}, printPortfolioSummary: () => {},
    claudeBatchAnalysis: async ({ candidatesToValidate }) => ({
      journals: {}, newsBlocked: [], newsBoosted: [],
      validations: Object.fromEntries(candidatesToValidate.map(c => [c.symbol, { approved: true, reason: "ok" }]))
    }),
    getAdaptiveThreshold: () => 4, getWeight: () => 0, sleep: async () => {}, sendTelegram: async () => {},
    notifyTrade: async (type, d) => { w.messages.push([type, d]); },
    updateCoinHistory: () => {}, updateDynamicWeights: () => {}, updateRegimeStats: () => {},
    _fetchAllTickers: async () => [{ contract: SYM, volume_24h_quote: 2e6, last: w.price }],
    _fetchAllContracts: async () => [SYM],
    _fetchCandles: async (s) => (s === "BTC-USDT-SWAP" ? w.btc
      : w.c15 || Array.from({ length: 60 }, (_, i) => bar(w.price, w.price + 0.1, w.price - 0.1, w.price, Date.now() - (60 - i) * 900000))),
    _fetchFundingRate: async () => 0, _fetchLunarCrush: async () => ({}), _loadTodayTrades: async () => [],
    _fetchOpenInterest: async () => w.oi, _getApiHealth: () => ({ tripped: false }),
    _getTimeFilter: () => ({ shouldAvoidEntry: false, scoreAdjustment: 0, utcHour: 10, utcMin: 0 }),
    _scoreSymbol: async () => (w.scored ? candidate({
      symbol: SYM, price: 95.5, sl: 94.3, tp: 98, riskReward: 2, score: 6.5, mrRange: undefined,
      rsiVal: 28, _candles1h: rangeCandles(), _srLevels: { supports: [], resistances: [] }
    }) : null)
  };
  w.run = () => runBot({}, w.deps);
  return w;
}

test("runBot: queued is not opened, then fills, takes the mean, runs to the far side", async () => {
  const w = world();
  await w.run();
  assert.equal(w.state.lastScanSummary.openedCount, 0);
  assert.equal(w.state.lastScanSummary.queuedCount, 1);
  assert.equal(w.state.decisionLog.at(-1).outcome, "queued");
  assert.ok(w.state.pendingLimits[SYM]);
  assert.equal(Object.keys(w.state.positions).length, 0);

  w.scored = false;
  w.price = w.state.pendingLimits[SYM].limitPrice - 0.05;
  await w.run();
  const pos = w.state.positions[SYM];
  assert.ok(pos?.singleEntry && pos.mrPlan.farTarget > 98);
  assert.equal(pos.entryLiquidity, "maker");
  assert.equal(w.state.decisionLog.at(-1).skipReason, "limit-filled");

  w.price = 98.1;
  await w.run();
  assert.equal(w.state.trades[50].reason, "partial-mr-mean");
  assert.equal(w.state.trades[50].exitPrice, 98);

  w.price = pos.mrPlan.farTarget + 0.1;
  await w.run();
  assert.equal(w.state.trades[51].reason, "mr-far-target");
  assert.equal(Object.keys(w.state.positions).length, 0);
  near(w.state.cash - 10000, w.state.trades.reduce((s, t) => s + t.pnl, 0), 1e-4);
  assert.deepEqual(w.messages.map(m => m[0]), ["OPEN", "PARTIAL", "CLOSE"]);
  near(w.messages[2][1].pnl, w.state.trades[51].pnl);
});

const lastReason = (w) => w.state.decisionLog.at(-1).skipReason;

test("runBot: each filter blocks and logs its own reason", async () => {
  const crash = bar(100000, 100000, 98000, 98500);
  const shock = world({ btc: btc15([calm, calm, calm, crash]) });
  await shock.run();
  assert.equal(lastReason(shock), "mr-btc-shock");

  const oi = world({ oi: [100, 100, 100, 100, 100, 110].map((v, i) => ({ time: i, oi: v })) });
  await oi.run();
  assert.equal(lastReason(oi), "mr-oi-building");

  const trend = world();
  const score = trend.deps._scoreSymbol;
  trend.deps._scoreSymbol = async () => ({ ...(await score()), _candles1h: trendCandles() });
  await trend.run();
  assert.ok(["mr-no-range", "mr-coin-trending"].includes(lastReason(trend)));
});

test("runBot: network failures on the new lookups do not stop entries", async () => {
  const w = world();
  w.deps._fetchOpenInterest = async () => { throw new Error("down"); };
  const candles = w.deps._fetchCandles;
  w.deps._fetchCandles = async (s, ...r) => { if (s === "BTC-USDT-SWAP") throw new Error("down"); return candles(s, ...r); };
  await w.run();
  assert.equal(w.state.lastScanSummary.queuedCount, 1);
  w.scored = false;
  w.price = 90;
  await w.run();
  assert.equal(Object.keys(w.state.positions).length, 1, "a BTC lookup failure must not abort the run");
});

test("runBot: BTC shock or a regime change pulls waiting orders", async () => {
  const a = world(); await a.run(); a.scored = false;
  a.btc = btc15([calm, calm, calm, bar(100000, 100000, 98000, 98500)]);
  a.price = 90;
  await a.run();
  assert.equal(Object.keys(a.state.positions).length + Object.keys(a.state.pendingLimits).length, 0);

  const b = world(); await b.run(); b.scored = false;
  b.state.lastRegime.label = "bear"; b.price = 90;
  await b.run();
  assert.equal(Object.keys(b.state.positions).length + Object.keys(b.state.pendingLimits).length, 0);
});

test("runBot: a trade whose range has broken is really closed, once, with the normal message", async () => {
  const w = world({ scored: false, price: 99.5 });
  w.state.positions[SYM] = {
    symbol: SYM, direction: "long", setupType: "mean-reversion", entryPrice: 100, size: 10, notional: 200, leverage: 5, sl: 90, tp: 110,
    atrVal: 5, singleEntry: true, entryFees: 0.5, maxFavorable: 100, openedAt: new Date(Date.now() - 2 * HOUR).toISOString(),
    mrPlan: { meanTarget: 110, meanPct: 1, farTarget: null, meanHit: false }
  };
  const q = HOUR / 4, open = Math.floor(Date.now() / q) * q;
  const candles = w.deps._fetchCandles;
  w.deps._fetchCandles = async (s, tf, n) => (s === SYM && n === 300
    ? Array.from({ length: 300 }, (_, i) => { const c = i >= 297 ? 99.5 : 101 + Math.sin(i); return bar(c, c + 0.2, c - 0.2, c, open - (299 - i) * q); })
    : candles(s, tf, n));
  await w.run();
  assert.equal(Object.keys(w.state.positions).length, 0);
  assert.equal(w.state.trades.at(-1).reason, "range-broken");
  assert.deepEqual(w.messages.map(m => m[0]), ["CLOSE"]);
  assert.ok(w.state.cooldowns[SYM]);
});

test("runBot: Claude is not asked when the trade could not open, nor twice for the same refused setup", async () => {
  let asked = 0;
  const count = (w, approved) => { w.deps.claudeBatchAnalysis = async ({ candidatesToValidate: cs }) => {
    asked++;
    return { journals: {}, validations: Object.fromEntries(cs.map(c => [c.symbol, { approved, reason: "x" }])) };
  }; return w; };

  const halted = count(world(), true);
  halted.state.peakValue = 12000; // 16.7% below the peak
  const alerts = [];
  halted.deps.sendTelegram = async (m) => { alerts.push(m); };
  await halted.run(); await halted.run();
  assert.equal(asked, 0);
  assert.equal(lastReason(halted), "pre-claude:circuit-breaker");
  assert.equal(alerts.length, 1, "the halt is still announced, once");

  const refused = count(world(), false);
  await refused.run();
  assert.equal(asked, 1);
  const first = refused.state.claudeValidations[SYM];
  first.ts -= 40 * 60000; await refused.run();
  assert.equal(asked, 1, "same setup within the hour: remembered by both services");
  first.ts -= 25 * 60000; await refused.run();
  assert.equal(asked, 2);
});

test("runBot: sideways trades are paused unless switched on", async () => {
  process.env.MR_TRADING = "false";
  try {
    const w = world();
    await w.run();
    assert.equal(lastReason(w), "mr-paused");
    assert.deepEqual([w.state.pendingLimits?.[SYM], Object.keys(w.state.positions).length], [undefined, 0]);
  } finally { process.env.MR_TRADING = "true"; }
});

test("runBot: with no track record a fixed rule decides at half size, without Claude", async () => {
  const start = (over = {}, env = {}) => {
    const w = world();
    w.state.trades = [];
    w.state.lastRegime.label = "bull";
    w.asked = 0;
    w.deps.claudeBatchAnalysis = async () => { w.asked++; return { journals: {}, validations: {} }; };
    const c = w.deps._scoreSymbol;
    w.deps._scoreSymbol = async () => ({ ...await c(), setupType: "trend", reasons: ["h4-bull", "volume", "ema-ribbon-bull", "time(+0.2)"], ...over });
    w.run = () => runBot(env, w.deps);
    return w;
  };
  const w = start();
  w.state.claudeValidations = { [SYM]: { ts: Date.now(), approved: false, fingerprint: "x" } };
  await w.run();
  assert.equal(w.asked, 0);
  const pos = w.state.positions[SYM];
  assert.equal(pos?.approvalType, "learning", lastReason(w));
  // Really half size: planned total 5% of the account instead of 10%, first fill two thirds of it.
  near(pos.notional, 10000 * 0.10 * 0.5 * 2 / 3, 1);

  const few = start({ reasons: ["h4-bull", "volume", "time(+0.2)"] });
  await few.run();
  assert.equal(lastReason(few), "learning-rule");

  const real = start({}, { LIVE_MODE: "true" });
  await real.run();
  assert.equal(real.asked, 1, "never on a live-money account");

  const done = start();
  done.state.trades = past();
  await done.run();
  assert.equal(done.asked, 1, "after 50 closed positions Claude decides again");
});
