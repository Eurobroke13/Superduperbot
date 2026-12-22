// =============================================================================
// MEAN-REVERSION (SIDEWAYS) RULES — pure functions, no IO.
//
// Shared by the live runner and backtest.js so the two cannot drift apart.
// Every threshold here is a judgement call, NOT fitted to history: the sandbox
// this was written in had no exchange access. Judge them on live results.
// =============================================================================
import { atr, choppinessIndex } from "./indicators.js";

// ── Per-coin range check ─────────────────────────────────────────────────────
// The regime label is computed from BTC only. This asks whether THIS coin is
// ranging: has it been turned back from both sides at least twice?
export const RANGE_LOOKBACK = 72;       // 1h bars = 3 days
export const RANGE_MIN_BARS = 48;
export const RANGE_MIN_TOUCHES = 2;     // per side; the current visit counts as one
export const CHOP_PERIOD = 24;          // one day of 1h bars
export const CHOP_MIN = 38.2;           // the textbook "this is trending" line

/**
 * Count separate visits to an edge zone. A visit only counts again after price
 * has travelled 35% of the range away from it, so one long stay at the edge is
 * one touch, not twenty. (Zone/retreat were chosen for how MANY setups they let
 * through on sample data — roughly 25-50% — not for profit.)
 */
function countTouches(bars, inZone, hasLeft) {
  let touches = 0;
  let armed = true;
  for (const bar of bars) {
    if (inZone(bar)) {
      if (armed) { touches++; armed = false; }
    } else if (hasLeft(bar)) {
      armed = true;
    }
  }
  return touches;
}

export function analyzeRange(candles1h) {
  if (!Array.isArray(candles1h) || candles1h.length < RANGE_MIN_BARS) return null;
  const bars = candles1h.slice(-RANGE_LOOKBACK);
  const highs = bars.map(c => c.high);
  const lows = bars.map(c => c.low);
  const closes = bars.map(c => c.close);
  const high = Math.max(...highs);
  const low = Math.min(...lows);
  const height = high - low;
  if (!(height > 0)) return null;

  const zone = height * 0.25;
  return {
    high, low, height,
    atr: atr(highs, lows, closes, 14),
    chop: choppinessIndex(highs, lows, closes, CHOP_PERIOD),
    touchesHigh: countTouches(bars, b => b.high >= high - zone, b => b.low <= high - height * 0.35),
    touchesLow: countTouches(bars, b => b.low <= low + zone, b => b.high >= low + height * 0.35)
  };
}

export function checkCoinRange(range) {
  if (!range) return { ok: true, reason: "mr-range-no-data" }; // fail open
  if (range.chop !== null && range.chop < CHOP_MIN) {
    return { ok: false, reason: "mr-coin-trending", detail: `chop=${range.chop.toFixed(1)}` };
  }
  if (range.touchesHigh < RANGE_MIN_TOUCHES || range.touchesLow < RANGE_MIN_TOUCHES) {
    return {
      ok: false,
      reason: "mr-no-range",
      detail: `touches high=${range.touchesHigh} low=${range.touchesLow}`
    };
  }
  return { ok: true, reason: "mr-range-ok" };
}

// ── Exit plan ────────────────────────────────────────────────────────────────
export const MR_MEAN_CLOSE_PCT = 0.65;
export const MR_RUNNER_MAX_HOURS = 24;

/**
 * candidate.tp is already the mean (nearest of EMA/VWAP). Sell most there; aim
 * the rest at the far side of the range, 0.25 ATR short of the edge. When the
 * far side is not at least 0.5 ATR past the mean there is nothing worth holding
 * for, so farTarget is null and the whole position closes at the mean.
 */
export function buildMrPlan(candidate, range) {
  const { signal, price, tp, atrVal } = candidate;
  const dir = signal === "long" ? 1 : -1;
  if (![price, tp, atrVal].every(Number.isFinite) || (tp - price) * dir <= 0) return null;
  let farTarget = null;
  if (range) {
    const far = signal === "long" ? range.high - atrVal * 0.25 : range.low + atrVal * 0.25;
    if ((far - tp) * dir >= atrVal * 0.5) farTarget = far;
  }
  return { meanTarget: tp, meanPct: farTarget === null ? 1 : MR_MEAN_CLOSE_PCT, farTarget, meanHit: false };
}

/**
 * Exit check for positions carrying an mrPlan. Fill assumptions:
 *   - targets are resting limit orders → filled AT the target, maker fee
 *   - stops are market orders → filled at the stop or the current price,
 *     whichever is worse, taker fee
 * If one bar touched both stop and target, the stop is assumed to come first.
 */
export function checkMrPlanExit(pos, price, high, low, hoursOpen, roundTripFeePct = 0.001) {
  const plan = pos.mrPlan;
  const long = pos.direction === "long";
  const dir = long ? 1 : -1;
  const reached = (level) => (long ? high >= level : low <= level);
  const entryAtr = pos.atrVal;
  // When the stop moves, wicks from before the move must not trigger it: the
  // timestamp lets barExtremesSinceEntry ignore the rest of the current bar.
  const raiseStop = (level) => {
    if (long ? level <= pos.sl : level >= pos.sl) return;
    pos.sl = level;
    pos.stopMovedAt = new Date().toISOString();
  };

  if (long ? low <= pos.sl : high >= pos.sl) {
    return {
      exit: true, reason: "stop-loss", partial: false, liquidity: "taker",
      fillPrice: long ? Math.min(pos.sl, price) : Math.max(pos.sl, price)
    };
  }
  if (pos.liquidationPrice && (long ? low <= pos.liquidationPrice : high >= pos.liquidationPrice)) {
    return { exit: true, reason: "liquidation", partial: false, liquidity: "taker", fillPrice: pos.liquidationPrice };
  }

  if (!plan.meanHit && reached(plan.meanTarget)) {
    if (plan.farTarget === null || reached(plan.farTarget)) {
      return { exit: true, reason: "mr-mean-target", partial: false, liquidity: "maker", fillPrice: plan.meanTarget };
    }
    plan.meanHit = true;
    // Breakeven AFTER fees, so a runner that comes all the way back costs nothing.
    raiseStop(pos.entryPrice * (1 + dir * roundTripFeePct));
    return {
      exit: false, partial: true,
      partialCloses: [{ pct: plan.meanPct, reason: "mr-mean", fillPrice: plan.meanTarget, liquidity: "maker" }]
    };
  }
  if (plan.meanHit && reached(plan.farTarget)) {
    return { exit: true, reason: "mr-far-target", partial: false, liquidity: "maker", fillPrice: plan.farTarget };
  }

  const profitATRs = entryAtr > 0 ? ((price - pos.entryPrice) * dir) / entryAtr : 0;
  if (plan.meanHit) {
    if (hoursOpen >= MR_RUNNER_MAX_HOURS) return { exit: true, reason: "mr-runner-expired", partial: false, liquidity: "taker", fillPrice: price };
    return { exit: false, partial: false };
  }
  // Same time limits as before the overhaul.
  if (hoursOpen >= 8 && profitATRs < 0) return { exit: true, reason: "mr-underwater-8h", partial: false, liquidity: "taker", fillPrice: price };
  if (hoursOpen > 8 && profitATRs < 0.5) return { exit: true, reason: "mr-time-expired", partial: false, liquidity: "taker", fillPrice: price };
  // Once 1 ATR in profit, stop giving it back (also unchanged).
  if (profitATRs >= 1.0) raiseStop(pos.entryPrice + dir * entryAtr * 0.2);
  return { exit: false, partial: false };
}

// ── BTC shock ────────────────────────────────────────────────────────────────
export const SHOCK_ATR_MULT = 2.5;
export const SHOCK_MIN_PCT = 0.006;     // ignore "outsized" moves on a dead-flat tape
export const SHOCK_PAUSE_BARS = 4;      // 4 × 15m = one hour

/** Any of the last hour's BTC 15m bars moving > 2.5× its usual range AND > 0.6%. */
export function detectBtcShock(candles15m) {
  if (!Array.isArray(candles15m) || candles15m.length < SHOCK_PAUSE_BARS + 16) return { shock: false, reason: "no-data" };
  const recent = candles15m.slice(-SHOCK_PAUSE_BARS);
  const base = candles15m.slice(0, -SHOCK_PAUSE_BARS);
  const usual = atr(base.map(c => c.high), base.map(c => c.low), base.map(c => c.close), 14);
  let prevClose = base[base.length - 1].close;
  for (const c of recent) {
    const range = Math.max(c.high, prevClose) - Math.min(c.low, prevClose);
    const pct = range / prevClose;
    if (range > usual * SHOCK_ATR_MULT && pct > SHOCK_MIN_PCT) {
      return { shock: true, reason: `BTC moved ${(pct * 100).toFixed(2)}% in 15m (${(range / usual).toFixed(1)}x normal)` };
    }
    prevClose = c.close;
  }
  return { shock: false, reason: "calm" };
}

// ── Open interest ────────────────────────────────────────────────────────────
export const OI_WINDOW_HOURS = 4;
export const OI_BUILD_PCT = 0.03;
export const OI_FLUSH_PCT = -0.02;

/**
 * Price moved into our entry. Who moved it?
 *   OI rising  → new positions are backing the move → likelier a real breakout → block
 *   OI falling → positions being closed/liquidated  → likelier to snap back    → tag
 * OKX only publishes liquidations over a live websocket, so forced selling is
 * inferred from the OI drop rather than read directly.
 * @param {Array<{time:number, oi:number}>} oiHistory oldest → newest, hourly
 */
export function assessOpenInterest(candidate, oiHistory, candles1h) {
  const neutral = { action: "neutral", change: null };
  if (!Array.isArray(oiHistory) || oiHistory.length <= OI_WINDOW_HOURS) return neutral;
  if (!Array.isArray(candles1h) || candles1h.length <= OI_WINDOW_HOURS) return neutral;
  const now = oiHistory[oiHistory.length - 1].oi;
  const before = oiHistory[oiHistory.length - 1 - OI_WINDOW_HOURS].oi;
  if (!(before > 0) || !(now > 0)) return neutral;
  const change = now / before - 1;
  const move = candidate.price - candles1h[candles1h.length - 1 - OI_WINDOW_HOURS].close;
  const intoEntry = candidate.signal === "long" ? -move : move;
  if (!(intoEntry >= candidate.atrVal * 0.5)) return { action: "neutral", change };
  if (change >= OI_BUILD_PCT) return { action: "block", change };
  if (change <= OI_FLUSH_PCT) return { action: "flush", change };
  return { action: "neutral", change };
}

// ── Limit entry at the range edge ────────────────────────────────────────────
export const MR_LIMIT_TTL_MS = 60 * 60 * 1000;

/** Rest at the range edge, but never closer than 0.1 or further than 0.5 ATR. */
export function mrLimitPrice(direction, currentPrice, atrVal, range) {
  const edge = range ? (direction === "long" ? range.low : range.high) : null;
  const wanted = edge === null
    ? atrVal * 0.25
    : (direction === "long" ? currentPrice - edge : edge - currentPrice);
  const offset = Math.min(atrVal * 0.5, Math.max(atrVal * 0.1, wanted));
  return direction === "long" ? currentPrice - offset : currentPrice + offset;
}

/**
 * Did the market trade through the order after it was placed? Bars that opened
 * before the order existed may contain older wicks, so only later bars and the
 * live price count. A mere touch is not a fill — price must trade past it.
 */
export function mrLimitFilled(order, candles, livePrice) {
  const placed = new Date(order.createdAt).getTime();
  const prices = (candles || []).filter(c => c.time >= placed).map(c => (order.direction === "long" ? c.low : c.high));
  if (Number.isFinite(livePrice)) prices.push(livePrice);
  return prices.some(p => (order.direction === "long" ? p < order.limitPrice : p > order.limitPrice));
}
