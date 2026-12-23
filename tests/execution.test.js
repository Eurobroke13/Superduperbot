/**
 * Tests for bot/execution.js — the position-open + scaling critical path.
 *
 *  - portfolioValue: cash + reserved notional + clamped unrealized PnL
 *  - openPositionGradual: sizing, MAX_POSITION_SHARE cap, leverage tiers (max 4x),
 *    circuit breaker, invalid-stop / cash-too-low guards, tranche plan
 *  - checkDCA: one cheaper buy, never above the plan, stop never moves
 *  - checkDCA: early-return guards (no network)
 *
 * execution.js does not import db.js, so a plain static import works.
 */
import assert from "node:assert/strict";
import test from "node:test";
import {
  portfolioValue,
  openPositionGradual,
  averageDownCheck,
  checkDCA
} from "../bot/execution.js";

function freshState(overrides = {}) {
  return {
    cash: 10000,
    positions: {},
    trades: [],
    peakValue: 10000,
    ...overrides
  };
}

function longCandidate(overrides = {}) {
  return {
    symbol: "TEST-USDT-SWAP",
    signal: "long",
    price: 100,
    sl: 95,
    tp: 130,
    atrVal: 2,
    riskReward: 2,
    score: 6,
    reasons: ["ema-ribbon-bull"],
    setupType: "trend",
    approvalType: "auto",
    ...overrides
  };
}

// ───────────────────────── portfolioValue ─────────────────────────

test("portfolioValue - cash only when no positions", () => {
  assert.equal(portfolioValue(freshState({ cash: 1234 })), 1234);
});

test("portfolioValue - adds reserved notional", () => {
  const state = freshState({
    cash: 1000,
    positions: { A: { symbol: "A", direction: "long", entryPrice: 10, size: 5, notional: 500 } }
  });
  // no livePrices -> no unrealized; value = cash + reserved
  assert.equal(portfolioValue(state), 1500);
});

test("portfolioValue - adds unrealized PnL when live prices supplied", () => {
  const state = freshState({
    cash: 1000,
    positions: { A: { symbol: "A", direction: "long", entryPrice: 10, size: 5, notional: 500 } }
  });
  // price 12 -> pnl = (12-10)*5 = 10
  assert.equal(portfolioValue(state, { A: 12 }), 1000 + 500 + 10);
});

test("portfolioValue - clamps unrealized loss at -notional", () => {
  // NOTE: a live price of exactly 0 is treated as "no price" (falsy guard in
  // execution.js), so we use a small non-zero price to exercise the clamp.
  const state = freshState({
    cash: 1000,
    positions: { A: { symbol: "A", direction: "long", entryPrice: 10, size: 5, notional: 500 } }
  });
  // price 1 -> raw pnl = (1-10)*5 = -45, above -notional floor -> -45
  assert.equal(portfolioValue(state, { A: 1 }), 1000 + 500 - 45);
  // extreme: size huge so raw loss exceeds notional and gets clamped
  const state2 = freshState({
    cash: 1000,
    positions: { A: { symbol: "A", direction: "long", entryPrice: 10, size: 1000, notional: 500 } }
  });
  // raw pnl = (1-10)*1000 = -9000, clamped to -500
  assert.equal(portfolioValue(state2, { A: 1 }), 1000 + 500 - 500);
});

// ───────────────────────── openPositionGradual ─────────────────────────

test("openPositionGradual - opens with two thirds of the planned size", () => {
  const state = freshState();
  const res = openPositionGradual(longCandidate(), state);
  assert.equal(res.opened, true);
  const pos = state.positions["TEST-USDT-SWAP"];
  assert.ok(pos, "position should exist");
  // riskAmount=300, slDist=5, size=60, notional=6000 -> capped to maxNotional=1000
  const first = 1000 * 2 / 3, fee = first * 4 * 0.0005; // 4x leverage, 0.05% taker
  assert.ok(Math.abs(pos.notional - first) < 1e-9);
  assert.ok(Math.abs(state.cash - (10000 - first - fee)) < 1e-9);
  assert.ok(Math.abs(pos.entryFees - fee) < 1e-9);
  assert.equal(pos.tranches.filledCount, 1);
  assert.equal(pos.tranches.plan.totalNotional, 1000);
});

test("openPositionGradual - respects MAX_POSITION_SHARE cap (10%)", () => {
  const state = freshState({ cash: 10000, peakValue: 10000 });
  // very tight stop would create huge size; must be capped to 10% of portfolio
  const res = openPositionGradual(longCandidate({ sl: 99.9 }), state);
  assert.equal(res.opened, true);
  assert.equal(state.positions["TEST-USDT-SWAP"].tranches.plan.totalNotional, 1000);
});

test("openPositionGradual - leverage scales with score", () => {
  const tiers = [
    { score: 8, lev: 4 },
    { score: 7, lev: 4 },
    { score: 6, lev: 4 },
    { score: 5, lev: 3 },
    { score: 4, lev: 2 }
  ];
  for (const { score, lev } of tiers) {
    const state = freshState();
    openPositionGradual(longCandidate({ score }), state);
    assert.equal(state.positions["TEST-USDT-SWAP"].leverage, lev, `score ${score} -> lev ${lev}`);
  }
});

test("openPositionGradual - circuit breaker blocks at >=15% drawdown", () => {
  // currVal = cash = 8000, peakValue 10000 -> drawdown 0.2 >= 0.15
  const state = freshState({ cash: 8000, peakValue: 10000 });
  const res = openPositionGradual(longCandidate(), state);
  assert.equal(res.opened, false);
  assert.equal(res.reason, "circuit-breaker");
  assert.equal(state.circuitBreakerActive, true);
  assert.equal(state.positions["TEST-USDT-SWAP"], undefined);
});

test("openPositionGradual - rejects zero stop distance", () => {
  const state = freshState();
  const res = openPositionGradual(longCandidate({ sl: 100 }), state); // sl == price
  assert.equal(res.opened, false);
  assert.equal(res.reason, "invalid-stop-distance");
});

test("openPositionGradual - rejects when cash below tranche-1 need", () => {
  // Inflate portfolio value via an existing position so maxNotional is high,
  // but keep state.cash below the resulting tranche-1 requirement.
  const state = freshState({
    cash: 300,
    peakValue: 10000,
    positions: { OLD: { symbol: "OLD", direction: "long", entryPrice: 1, size: 1, notional: 9700 } }
  });
  // currVal = 300 + 9700 = 10000; maxNotional = 1000; first buy = 667 > cash 300
  const res = openPositionGradual(longCandidate(), state);
  assert.equal(res.opened, false);
  assert.equal(res.reason, "cash-too-low");
});

test("openPositionGradual - liquidation price on the losing side", () => {
  const state = freshState();
  openPositionGradual(longCandidate(), state);
  assert.ok(state.positions["TEST-USDT-SWAP"].liquidationPrice < 100);
  const other = freshState();
  openPositionGradual(longCandidate({ signal: "short", sl: 105, tp: 70 }), other);
  assert.ok(other.positions["TEST-USDT-SWAP"].liquidationPrice > 100);
});

// ───────────────────────── checkDCA ─────────────────────────

const rising = (n = 100, from = 80, step = 0.2) => Array.from({ length: n }, (_, i) => {
  const p = from + i * step + 0.4 * Math.sin(i);
  return { open: p, high: p + 0.3, low: p - 0.3, close: p, volume: 1000 };
});
const mirror = (cs) => cs.map(c => ({ open: 200 - c.open, high: 200 - c.low, low: 200 - c.high, close: 200 - c.close, volume: c.volume }));
function opened(signal = "long", hours = 2) {
  const state = freshState();
  openPositionGradual(longCandidate(signal === "long" ? {} : { signal: "short", sl: 105, tp: 70 }), state);
  const pos = state.positions["TEST-USDT-SWAP"];
  pos.openedAt = new Date(Date.now() - hours * 3600000).toISOString();
  return { state, pos };
}
const good = { _fetchCandles: async () => rising() };
const never = { _fetchCandles: async () => assert.fail("must not even look") };

test("averageDownCheck - yes in a healthy trend, no when momentum and value are against it, both sides alike", () => {
  assert.equal(averageDownCheck("long", rising(), 99).ok, true);
  assert.equal(averageDownCheck("short", mirror(rising()), 101).ok, true);
  assert.equal(averageDownCheck("short", rising(), 99).ok, false);
  const falling = rising(100, 120, -0.2).map((c, i) => (i > 80 ? { ...c, close: c.close - (i - 80) * 0.3 } : c));
  assert.match(averageDownCheck("long", falling, 94).reason, /against/);
  assert.equal(averageDownCheck("long", rising(20), 99).ok, false);
});

for (const [signal, price, candles] of [["long", 98, rising()], ["short", 102, mirror(rising())]]) {
  test(`checkDCA - ${signal}: one cheaper buy up to the plan, better average, same stop, targets follow`, async () => {
    const { state, pos } = opened(signal);
    const sl = pos.sl, cash = state.cash, told = [];
    await checkDCA(pos, price, state, null, { _fetchCandles: async () => candles, notifyTrade: async (a, d) => told.push([a, d.added]) });
    assert.equal(pos.dcaApplied, true);
    assert.ok(Math.abs(pos.notional - 1000) < 1e-6, `${pos.notional}`);
    assert.equal(pos.sl, sl, "a losing trade never gets a wider stop");
    const avg = (100 * 2 + price) / 3, dir = signal === "long" ? 1 : -1;
    assert.ok(Math.abs(pos.entryPrice - avg) < 1e-9);
    assert.ok(Math.abs(pos.tpLevels.tp1.price - (avg + dir * 4)) < 1e-9);
    assert.ok(cash - state.cash > 333);
    assert.equal(told[0][0], "DCA");
    await checkDCA(pos, price, state, null, never); // never twice
  });
}

test("checkDCA - never adds to a winner, near the entry, near the stop, too soon, or after a target", async () => {
  for (const price of [103, 110, 100, 99, 96.5, 95.5]) {
    const { state, pos } = opened();
    await checkDCA(pos, price, state, null, never);
    assert.equal(pos.dcaApplied, false, `at ${price}`);
  }
  const young = opened("long", 0.5);
  await checkDCA(young.pos, 98, young.state, null, never);
  const banked = opened();
  banked.pos.tpLevels.tp1.hit = true;
  await checkDCA(banked.pos, 98, banked.state, null, never);
});

test("checkDCA - a position already at its planned size buys nothing; an old 40% one only adds half of itself", async () => {
  const full = opened();
  full.pos.notional = 1000;
  await checkDCA(full.pos, 98, full.state, null, never);
  const old = opened();
  old.pos.notional = 400;
  await checkDCA(old.pos, 98, old.state, null, good);
  assert.equal(old.pos.notional, 600);
});

test("checkDCA - no cash, no buy", async () => {
  const { state, pos } = opened();
  state.cash = 1; state.peakValue = 0;
  await checkDCA(pos, 98, state, null, good);
  assert.equal(pos.dcaApplied, false);
});
