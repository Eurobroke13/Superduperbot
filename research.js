// =============================================================================
// STRATEGY RESEARCH — tests ideas on ~2 years of OKX prices. Places no trades,
// touches no database, changes nothing in the live bot.
//
//   npm run research        (Railway one-off service, see CLAUDE.md)
//
// Why not backtest.js: it reads 4H/daily candles that had not closed yet (it can
// see up to 3 hours ahead), fills scale-ins at the original entry price, and has
// its own copy of the exits. This file only uses closed candles, enters at the
// NEXT hour's open, charges fees + slippage, and calls the live exit functions.
//
// It answers "does idea X beat what the bot does today?", never "how much would
// the bot earn": Claude's approval, the 15m checks and funding are not simulated,
// and coins delisted during the year are missing.
//
//   node research.js            every section
//   node research.js --trades   only: adding to winners or averaging down, the
//                               15m and 30m chart, Fibonacci (part of npm run research)
// =============================================================================
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { API_BASE, ATR_SL_MULT, MAX_POSITIONS, MR_PRIMARY_THRESHOLD } from "./bot/config.js";
import { atr, ema, findSupportResistance, findSupportResistanceH4, macd, rsiSeries, sma, vwap } from "./bot/indicators.js";
import { detectRegime } from "./bot/regime.js";
import { applyRegimeHysteresis, applySyncFilters, buildRegimeConsensus, compute4hBias } from "./bot/runner-utils.js";
import { checkCorrelationExposure, scoreFromData } from "./bot/scoring.js";
import { isConfirmedSweep } from "./bot/sweep-confirmation.js";
import { checkMinRR } from "./bot/risk-gates.js";
import { checkGraduatedExit } from "./bot/exits.js";
import { afterExit, WATCH_HOURS } from "./bot/after-close.js";
import { averageDownCheck, FIRST_ENTRY_SHARE, inDcaZone } from "./bot/execution.js";
import { checkEarlyReversalTighten, checkMeanReversionExit } from "./bot/entry-improvements.js";
import { FRICTION_CONFIG } from "./bot/friction.js";
import { openStore } from "./research-store.js";
import { assessPosition, CHECK_BARS, firstTargetHit } from "./bot/position-check.js";
import {
  analyzeRange, buildMrPlan, checkCoinRange, checkMrPlanExit, detectBtcShock, mrLimitPrice
} from "./bot/mean-reversion.js";

export const HOUR = 3600000;
const COINS = Number(process.env.RESEARCH_COINS || 60);
const LAST = process.argv.includes("--last");   // the last test, see last-research.js
const SIMPLE = process.argv.includes("--simple"); // limit orders only, see simple-research.js
const TRADES_ONLY = LAST || SIMPLE || process.argv.includes("--trades");
// The combined model needs trades from 2024 to learn from before it is judged on 2025.
const MONTHS = Number(process.env.RESEARCH_MONTHS || (TRADES_ONLY ? 30 : 24));
const WARMUP = 500;                 // CANDLE_LIMIT: what the live scorer sees
const MAX_HOLD = 168;               // live max age, hours
const SLIP = 0.0003;
const TAKER = FRICTION_CONFIG.takerFeePct;
const MAKER = FRICTION_CONFIG.makerFeePct;
const BAR = HOUR / 4;                // exits run on 15m bars, like the live bot
const BREAKDOWN_LOOKBACK = 48;

// ── Exit simulation ──────────────────────────────────────────────────────────
const sideOf = (c) => (c.signal === "long" ? 1 : -1);

/** Net % of the full planned position, tracking partial fills and partial closes. */
function ledger(dir) {
  let net = 0;
  return {
    open(weight, price, fee) { this.lots.push([weight, price]); net -= weight * fee; },
    lots: [],
    size() { return this.lots.reduce((s, [w]) => s + w, 0); },
    avg() { return this.lots.reduce((s, [w, p]) => s + w * p, 0) / this.size(); },
    close(pct, price, fee) {
      for (const lot of this.lots) {
        const w = lot[0] * pct;
        net += w * ((price / lot[1] - 1) * dir) - w * fee;
        lot[0] -= w;
      }
    },
    net: () => net * 100
  };
}

const checkSaysExit = (check, pos, bar, hours) =>
  !!check && !firstTargetHit(pos) && hours >= 0.5 && check(bar.time);

/**
 * Non-MR exits, using the live functions.
 *   beAt        "t2"  = today: stop jumps to entry when the +0.5 ATR add fills
 *               "1atr" = only once the trade is 1 ATR in profit
 *               "tp1" = not before the first take-profit
 *   check(T)      true when the live position check, run on the 15m candle that
 *                 opened at T, says to get out; needs two candles inside the trade
 *   free          no fees or slippage: shows what the idea earns before costs
 *   earlyTighten  the old rule that shrinks the stop after 3h / 6h of no progress
 *   avgDown(T, price)  LIVE since 24 Dec 2026 when set: two thirds at the start,
 *                 nothing added on the way up, the last third once if price has
 *                 fallen into the zone and this says yes. The stop stays put.
 *                 `() => false` = one entry and nothing else.
 *   runner        no final target: after TP2 the rest follows the price (bot/exits.js)
 *   limit         (true or a number of ATR) wait up to 4 hours for a price 0.25 ATR better instead of paying the
 *                 market price; price must trade THROUGH the order. Entry and targets
 *                 then pay the maker fee. null = never filled, so no trade.
 */
const LIMIT_ATR = 0.25, LIMIT_BARS = 16;
// Where a limit order can wait: a fixed discount in ATR, or a real level on the chart.
export const ORDERS = [
  { name: "small discount, 0.25 ATR", depth: 0.25 }, { name: "medium discount, 0.5 ATR", depth: 0.5 },
  { name: "large discount, 1 ATR", depth: 1 }, { name: "at support / resistance" }, { name: "at the 24h VWAP" }
];
/**
 * How far (in ATR) each order waits from `open`, the price when it is placed. A level
 * must lie 0.1 to 2 ATR on the better side; the order goes 0.05 ATR in front of it.
 * null = no such level, so no order. Longs wait above support, shorts below resistance.
 */
export function orderDepths(c, win, win4, open) {
  const dir = sideOf(c), depth = (p) => (open - p) * dir / c.atrVal - 0.05;
  const a = findSupportResistance(win.map(x => x.high), win.map(x => x.low), 80), b = findSupportResistanceH4(win4, 60);
  const near = [...a.supports, ...a.resistances, ...[...b.supports, ...b.resistances].map(x => x.price)].map(depth).filter(d => d >= 0.1 && d <= 2);
  const v = depth(vwap(win.map(x => x.high), win.map(x => x.low), win.map(x => x.close), win.map(x => x.volume), 24));
  return [...ORDERS.slice(0, 3).map(o => o.depth), near.length ? Math.min(...near) : null, v >= 0.1 && v <= 2 ? v : null];
}
/** A resting target order fills only when price goes a little beyond it. */
const through = (b) => ({ ...b, high: Math.max(b.close, b.high * 0.9998), low: Math.min(b.close, b.low * 1.0002) });

export function simTrend(c, bars, { beAt = "t2", earlyTighten = true, check = null, free = false, avgDown = null, limit = false, runner = false } = {}) {
  const [slip, taker, maker_] = free ? [0, 0, 0] : [SLIP, TAKER, MAKER];
  const dir = sideOf(c);
  const long = dir === 1;
  const A = c.atrVal;
  let entry = bars[0].open * (1 + dir * slip), start = 0;
  if (limit) {
    entry = bars[0].open - dir * (limit === true ? LIMIT_ATR : limit) * A;
    start = bars.slice(0, LIMIT_BARS).findIndex(x => (long ? x.low < entry : x.high > entry));
    if (start < 0) return null;
  }
  const wait = start / 4, target = limit ? maker_ : taker;
  // A divergence is wrong beyond its own low or high, wherever we got in.
  const slDist = c.stopIsLevel ? (entry - c.sl) * dir : Math.abs(c.price - c.sl);
  if (!(slDist > 0)) return null;
  const book = ledger(dir);
  const plan = { tranche2: { filled: false } };
  const pos = {
    direction: c.signal, setupType: c.setupType, entryPrice: entry, atrVal: A,
    sl: entry - dir * slDist, tp: c.tp, maxFavorable: entry, runner, tranches: { plan }
  };
  const tighten = (level) => { pos.sl = long ? Math.max(pos.sl, level) : Math.min(pos.sl, level); };
  const reached = (bar, level) => (long ? bar.high >= level : bar.low <= level);
  const isMR = c.setupType === "mean-reversion";
  book.open(avgDown ? FIRST_ENTRY_SHARE : 0.40, entry, target);
  let t3 = false, averaged = false;

  const n = Math.min(start + MAX_HOLD * 4, bars.length);
  for (let i = start; i < n; i++) {
    // On the fill bar only the bad extreme counts: the good one may have come first.
    const bar = !limit ? bars[i] : i > start ? through(bars[i]) : { ...bars[i], [long ? "high" : "low"]: long ? Math.min(bars[i].close, entry) : Math.max(bars[i].close, entry) };
    const hours = (i - start + 1) / 4;
    pos.openedAt = Date.now() - hours * HOUR;
    // 1. The stop that was already in place, assumed to come first. A gap through
    //    it fills at the open, not at the stop.
    if (long ? bar.low <= pos.sl : bar.high >= pos.sl) {
      const fill = i > start && (long ? bar.open < pos.sl : bar.open > pos.sl) ? bar.open : pos.sl;
      book.close(1, fill * (1 - dir * slip), taker);
      return { averaged, wait, exit: fill, net: book.net(), hours, reason: "stop" };
    }
    // 2. Scale-ins.
    const add = (weight, trigger) => {
      book.open(weight, (long ? Math.max(trigger, bar.open) : Math.min(trigger, bar.open)) * (1 + dir * slip), taker);
      pos.entryPrice = book.avg();
    };
    if (!avgDown && !plan.tranche2.filled && reached(bar, entry + dir * A * 0.5)) {
      add(0.35, entry + dir * A * 0.5);
      plan.tranche2.filled = true;
      if (beAt === "t2") tighten(entry);
    }
    if (plan.tranche2.filled && !t3 && reached(bar, entry + dir * A * 1.5)) {
      add(0.25, entry + dir * A * 1.5);
      t3 = true;
      if (beAt !== "tp1") tighten(entry + dir * A * 0.3);
    }
    if (beAt === "1atr" && reached(bar, entry + dir * A)) tighten(entry);
    // 3. Live take-profit logic. The stop was handled above, so hide this bar's
    //    adverse extreme from it.
    const r = checkGraduatedExit(pos, bar.close, long ? bar.high : bar.close, long ? bar.close : bar.low, bar.atr || A / 2);
    for (const pc of r.partialCloses || []) {
      const level = pos.tpLevels[pc.reason.startsWith("tp1") ? "tp1" : "tp2"].price;
      book.close(pc.pct, level, target);
    }
    if (r.exit) {
      const fill = r.reason === "take-profit-full" ? pos.tp : r.reason === "tp3-target" ? pos.tpLevels.tp3.price
        : r.reason === "stop-loss" ? pos.sl : bar.close;
      // partials booked in the same bar are reported only on non-exit results
      book.close(1, fill, r.reason.startsWith("t") ? target : taker);
      return { averaged, wait, exit: fill, net: book.net(), hours, reason: r.reason };
    }
    // 4. End-of-bar rules.
    if (checkSaysExit(check, pos, bar, hours)) {
      book.close(1, bar.close * (1 - dir * slip), taker);
      return { averaged, wait, exit: bar.close, net: book.net(), hours, reason: "position-check" };
    }
    if (isMR) {
      const m = checkMeanReversionExit(pos, bar.close, A, hours);
      if (m.exit) { book.close(1, bar.close * (1 - dir * slip), taker); return { averaged, net: book.net(), hours, reason: m.reason }; }
    }
    if (avgDown && !averaged && !firstTargetHit(pos) && hours >= 1 &&
        inDcaZone(dir * (pos.entryPrice - bar.close) / A) && !check?.(bar.time) && avgDown(bar.time + BAR, bar.close)) {
      averaged = true;
      book.open(1 - FIRST_ENTRY_SHARE, bar.close * (1 + dir * slip), taker);
      pos.entryPrice = book.avg();
      pos.tpLevels.tp1.price = pos.entryPrice + dir * A * 2;
      pos.tpLevels.tp2.price = pos.entryPrice + dir * A * 3.5;
    }
    if (earlyTighten && !avgDown) {
      const e = checkEarlyReversalTighten(pos, bar.close, A, hours);
      if (e.tighten) tighten(e.newSl);
    }
  }
  book.close(1, bars[n - 1].close * (1 - dir * slip), taker);
  return { averaged, wait, exit: bars[n - 1].close, net: book.net(), hours: (n - start) / 4, reason: "max-age" };
}

/** Yesterday's MR plan: one entry, most off at the mean, rest at the far side. */
export function simMr(c, bars, { limit = true, check = null, free = false } = {}) {
  const [slip, taker, maker_] = free ? [0, 0, 0] : [SLIP, TAKER, MAKER];
  const dir = sideOf(c);
  const long = dir === 1;
  const slDist = Math.abs(c.price - c.sl);
  let entry = bars[0].open * (1 + dir * slip);
  let fee = taker;
  let from = 0;
  if (limit) {
    // Live orders wait one hour and need price to trade THROUGH them.
    const want = mrLimitPrice(c.signal, bars[0].open, c.atrVal, c.mrRange);
    from = bars.slice(0, 4).findIndex(b => (long ? b.low < want : b.high > want));
    if (from < 0) return null;
    entry = want; fee = maker_;
  }
  const plan = buildMrPlan({ ...c, price: entry }, c.mrRange);
  if (!plan || Math.abs(c.tp - entry) / slDist < 0.8) return null;
  const pos = {
    direction: c.signal, entryPrice: entry, atrVal: c.atrVal, sl: entry - dir * slDist, mrPlan: plan
  };
  const book = ledger(dir);
  book.open(1, entry, fee);
  const n = Math.min(from + 48 * 4, bars.length);
  for (let i = from; i < n; i++) {
    const bar = bars[i];
    const stop = pos.sl;
    // On the fill bar we cannot know whether the good extreme came before the
    // fill, so only the bad one is allowed to count.
    const fillBar = limit && i === from;
    const hours = (i - from + 1) / 4;
    const high = fillBar && long ? bar.close : bar.high;
    const low = fillBar && !long ? bar.close : bar.low;
    const r = checkMrPlanExit(pos, bar.close, high, low, hours, taker * 2);
    for (const pc of r.partialCloses || []) book.close(pc.pct, pc.fillPrice, maker_);
    if (r.exit) {
      const fill = r.reason === "stop-loss" ? (long ? Math.min(stop, i > from ? bar.open : stop) : Math.max(stop, i > from ? bar.open : stop)) : r.fillPrice;
      const maker = r.liquidity === "maker";
      book.close(1, maker ? fill : fill * (1 - dir * slip), maker ? maker_ : taker);
      return { net: book.net(), hours, wait: from / 4, reason: r.reason };
    }
    if (checkSaysExit(check, pos, bar, hours)) {
      book.close(1, bar.close * (1 - dir * slip), taker);
      return { net: book.net(), hours, reason: "position-check" };
    }
  }
  book.close(1, bars[n - 1].close * (1 - dir * slip), taker);
  return { net: book.net(), hours: (n - from) / 4, wait: from / 4, reason: "end" };
}

/**
 * Entry quality, with no exit rule involved: which comes first, 1 ATR our way or
 * 1 ATR against us? A coin toss gives 50%. null = neither, or both in one bar.
 */
export function firstMove(c, bars) {
  const dir = sideOf(c), e = bars[0].open, A = c.atrVal;
  for (const b of bars.slice(0, 48 * 4)) {
    const up = b.high >= e + A, down = b.low <= e - A;
    if (up && down) return null;
    if (up || down) return (up ? 1 : -1) === dir ? 1 : 0;
  }
  return null;
}

/** Stopped out, and then price reached the first target (2 ATR) within 48h anyway? */
export function cameBack(c, bars, r) {
  if (r.reason !== "stop" && r.reason !== "stop-loss") return null;
  const dir = sideOf(c), goal = bars[0].open + dir * 2 * c.atrVal;
  const from = Math.round((r.hours + (r.wait || 0)) * 4);
  return bars.slice(from, from + 48 * 4).some(b => (dir === 1 ? b.high >= goal : b.low <= goal)) ? 1 : 0;
}

/** The same trade the other way round, stop and target mirrored. */
const reverse = (c) => ({ ...c, signal: c.signal === "long" ? "short" : "long", sl: 2 * c.price - c.sl, tp: 2 * c.price - c.tp });

/** "time(+0.2)" → nothing, "15m-green-cascade(3)" → "15m-green-cascade". */
export const indicatorsOf = (reasons = []) =>
  [...new Set(reasons.map(x => String(x).replace(/\(.*$/, "").trim()).filter(x => x && x !== "time"))];

/**
 * Fibonacci: how much of the last 3 days' swing has price given back?
 * Long: the low must come before the high. 0 = still at the high, 1 = back at the low.
 */
export function fibRetrace(direction, win) {
  const w = win.slice(-72);
  let hi = 0, lo = 0;
  w.forEach((c, i) => { if (c.high > w[hi].high) hi = i; if (c.low < w[lo].low) lo = i; });
  const range = w[hi].high - w[lo].low, now = w[w.length - 1].close;
  if (!(range > 0) || (direction === "long" ? lo > hi : hi > lo)) return null;
  return direction === "long" ? (w[hi].high - now) / range : (now - w[lo].low) / range;
}

/**
 * Support and resistance from the live finders (1h and 4h highs and lows).
 *   back   a level close behind the trade: support just under a long
 *   ahead  a level close in its way: resistance just above a long
 * "Close" = within 1 ATR.
 */
export function levelsNear(c, win, win4) {
  const a = findSupportResistance(win.map(x => x.high), win.map(x => x.low), 80), b = findSupportResistanceH4(win4, 60);
  const all = [...a.supports, ...a.resistances, ...[...b.supports, ...b.resistances].map(x => x.price)];
  const dist = all.map(p => (p - c.price) * sideOf(c) / c.atrVal);
  return { back: dist.some(d => d <= 0 && d >= -1), ahead: dist.some(d => d > 0 && d <= 1) };
}

/**
 * RSI divergence with both lows (or highs) taken at the SAME candles.
 * Long: price makes a lower low while RSI makes a higher low, the first one below 40.
 * Short: price makes a higher high while RSI makes a lower high, the first above 60.
 * `side` confirms a swing: that many candles on each side. `fresh` = candles since.
 */
export function rsiDivergence(direction, win, { side = 2, fresh = 6, span = 40 } = {}) {
  const long = direction === "long", n = win.length;
  if (n < 60) return null;
  const rsi = rsiSeries(win.map(c => c.close), 14);
  const v = (i) => (long ? win[i].low : -win[i].high), r = (i) => (long ? rsi[i] : 100 - rsi[i]);
  const swing = (i) => { for (let k = 1; k <= side; k++) if (!(v(i) < v(i - k) && v(i) <= v(i + k))) return false; return true; };
  let last = -1;
  for (let i = n - 1 - side; i >= n - side - fresh; i--) if (swing(i)) { last = i; break; }
  if (last < 0) return null;
  for (let i = last - 5; i >= Math.max(side + 14, last - span); i--) {
    if (!swing(i)) continue;
    // Only the nearest earlier swing counts, or some pair always fits.
    if (v(last) < v(i) && r(last) > r(i) + 2 && r(i) < 40) return { level: long ? win[last].low : win[last].high, at: win[last].time };
    return null;
  }
  return null;
}
/** Has the 15m chart already broken its last small swing in the trade's direction? */
export function brokeSwing(direction, win) {
  const long = direction === "long", n = win.length, h = (i) => (long ? win[i].high : -win[i].low);
  for (let i = n - 4; i >= Math.max(3, n - 28); i--) {
    if (h(i) > h(i - 1) && h(i) > h(i - 2) && h(i) >= h(i + 1) && h(i) >= h(i + 2)) return (long ? win[n - 1].close : -win[n - 1].close) > h(i);
  }
  return false;
}
/**
 * The entry decided on 15m. The 1h chart has picked the coin and direction; now wait up
 * to 4 hours for a dip of at least 0.25 ATR and for 15m to turn back up through its last
 * small high. The stop goes just under that dip. Mirrored for shorts. Null = no trade.
 * `near15` = 15m candles before the signal, `future` = those after it.
 */
export function entryOn15(c, near15, future) {
  const long = c.signal === "long", dir = long ? 1 : -1, A = c.atrVal;
  const seen = near15.slice(-40);
  let dip = c.price;
  for (let k = 0; k < Math.min(LIMIT_BARS, future.length - 1); k++) {
    const b = future[k];
    seen.push(b);
    dip = long ? Math.min(dip, b.low) : Math.max(dip, b.high);
    if ((dip - c.sl) * dir <= 0) return null; // the plan is already wrong
    if ((c.price - dip) * dir < 0.25 * A || !brokeSwing(c.signal, seen)) continue;
    const price = b.close, sl = dip - dir * 0.1 * A, risk = (price - sl) * dir / A;
    if (risk > 2.5) return null;
    return { at: k + 1, cand: { ...c, price, stopIsLevel: true, sl: risk >= 0.5 ? sl : price - dir * 0.5 * A } };
  }
  return null;
}
/** One proposal from a divergence, stop just beyond its low or high. Null if the stop is silly. */
function divergenceTrade(direction, div, price, A) {
  const dir = direction === "long" ? 1 : -1, sl = div.level - dir * 0.25 * A, risk = (price - sl) * dir / A;
  if (!(risk >= 0.5 && risk <= 2.5)) return null;
  return { signal: direction, setupType: "rsi-divergence", price, atrVal: A, sl, stopIsLevel: true, tp: price + dir * A * 5.5, score: 5, reasons: ["rsi-divergence"] };
}

function timedTrade(cand, near15, future, check) {
  const e = entryOn15(cand, near15, future);
  const r = e && simTrend(e.cand, future.slice(e.at), { check, avgDown: () => false });
  return r && { net: r.net, held: e.at / 4 + r.hours };
}

// ── Statistics ───────────────────────────────────────────────────────────────
export const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);

function rng(seed) { return () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32); }

/**
 * 95% range for mean(a) − mean(b), resampling whole WEEKS. Coins move together,
 * so treating trades as independent would make luck look like proof.
 * a and b are arrays of { t, v }.
 */
export function weekBootstrap(a, b, rounds = 2000) {
  const week = (x) => Math.floor(x.t / (7 * 24 * HOUR));
  const cells = new Map();
  const add = (list, k) => { for (const x of list) { const w = week(x); if (!cells.has(w)) cells.set(w, [0, 0, 0, 0]); const c = cells.get(w); c[k] += x.v; c[k + 1]++; } };
  add(a, 0); add(b, 2);
  const weeks = [...cells.values()];
  const rand = rng(42);
  const out = [], n = weeks.length, flat = new Float64Array(n * 4);
  weeks.forEach((c, i) => flat.set(c, i * 4));
  for (let r = 0; r < rounds; r++) {
    let av = 0, an = 0, bv = 0, bn = 0;
    for (let i = 0; i < n; i++) { const o = Math.floor(rand() * n) * 4; av += flat[o]; an += flat[o + 1]; bv += flat[o + 2]; bn += flat[o + 3]; }
    if (an && bn) out.push(av / an - bv / bn);
  }
  out.sort((x, y) => x - y);
  return out.length ? [out[Math.floor(out.length * 0.025)], out[Math.floor(out.length * 0.975)]] : [NaN, NaN];
}

/** The rule was fixed before any result was seen. Do not loosen it afterwards. */
export const MIN_TRADES = 60;
export function verdict(idea, today) {
  const diff = mean(idea.map(x => x.v)) - mean(today.map(x => x.v));
  const [lo, hi] = weekBootstrap(idea, today);
  const all = [...idea, ...today].map(x => x.t).sort((x, y) => x - y);
  const cut = all[Math.floor(all.length / 2)];
  const half = (f) => mean(idea.filter(f).map(x => x.v)) - mean(today.filter(f).map(x => x.v));
  const first = half(x => x.t < cut);
  const second = half(x => x.t >= cut);
  let word = "NO PROOF";
  if (idea.length < MIN_TRADES || today.length < MIN_TRADES) word = "TOO FEW TRADES";
  else if (lo > 0 && first > 0 && second > 0) word = "BETTER";
  else if (hi < 0 && first < 0 && second < 0) word = "WORSE";
  return { word, diff, lo, hi, first, second };
}

// ── Data ─────────────────────────────────────────────────────────────────────
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
let nextSlot = 0;
async function getJson(url) {
  for (let attempt = 0; attempt < 6; attempt++) {
    const wait = Math.max(0, nextSlot - Date.now());
    nextSlot = Math.max(Date.now(), nextSlot) + 125; // OKX allows 20 per 2s
    if (wait) await sleep(wait);
    try {
      const res = await fetch(url, { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(20000) });
      if (res.ok) {
        const json = await res.json();
        if (json.code === undefined || json.code === "0") return json.data || [];
      }
    } catch { /* retry */ }
    await sleep(1000 * (attempt + 1));
  }
  throw new Error(`gave up on ${url}`);
}

/** Closed candles, oldest first, back to `since`. */
export async function fetchHistory(instId, barName, barMs, since) {
  const rows = new Map();
  let after = "";
  for (;;) {
    const data = await getJson(`${API_BASE}/api/v5/market/history-candles?instId=${instId}&bar=${barName}&limit=300${after && `&after=${after}`}`);
    if (!data.length) break;
    for (const r of data) if (Number(r[0]) + barMs <= Date.now()) rows.set(Number(r[0]), r);
    const oldest = Math.min(...data.map(r => Number(r[0])));
    if (oldest <= since || String(oldest) === after) break;
    after = String(oldest);
  }
  return [...rows.values()]
    .map(r => ({ time: +r[0], open: +r[1], high: +r[2], low: +r[3], close: +r[4], volume: +r[5] }))
    .filter(c => c.time >= since && c.close > 0)
    .sort((x, y) => x.time - y.time);
}

/** fetchHistory that keeps what it has and only asks for what is new. */
export async function storedHistory(store, instId, barName, barMs, since, fetcher = fetchHistory) {
  const key = `okx-${instId}-${barName}`;
  const about = store.getJson(`${key}-about`), raw = about && store.get(key);
  let have = [];
  if (raw?.length && raw.length % 48 === 0 && about.since <= since) {
    have = unpack(new Float64Array(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.length)));
  }
  const last = have.at(-1)?.time;
  const fresh = await fetcher(instId, barName, barMs, last ? last + barMs : since);
  const all = last ? [...have, ...fresh.filter(c => c.time > last)] : fresh;
  if (fresh.length) {
    const p = pack(all);
    store.set(key, Buffer.from(p.buffer, p.byteOffset, p.byteLength));
    store.setJson(`${key}-about`, { since: have.length ? about.since : since });
  }
  return all.filter(c => c.time >= since);
}

/** Bigger candles from smaller ones; only complete, clock-aligned groups. */
export function aggregate(candles, size, ms) {
  const span = size * ms;
  const out = [];
  let g = [];
  for (const c of candles) {
    if (g.length && Math.floor(c.time / span) !== Math.floor(g[0].time / span)) g = [];
    g.push(c);
    if (g.length === size) {
      out.push({
        time: Math.floor(g[0].time / span) * span, open: g[0].open, close: c.close,
        high: Math.max(...g.map(x => x.high)), low: Math.min(...g.map(x => x.low)),
        volume: g.reduce((s, x) => s + x.volume, 0)
      });
      g = [];
    }
  }
  return out;
}
export const to4h = (c1h) => aggregate(c1h, 4, HOUR);

/** 15m ATR per bar, as the live exit check sees it at that bar's close. */
function addAtr(c15) {
  for (let i = 0; i < c15.length; i++) {
    const w = i < 14 ? null : c15.slice(Math.max(0, i - 99), i + 1);
    c15[i].atr = w ? atr(w.map(c => c.high), w.map(c => c.low), w.map(c => c.close), 14) : 0;
  }
  return c15;
}

/** Candles fully closed at time T. `ptr` moves forward only. */
function cursor(candles, barMs) {
  let i = 0;
  return (T) => { while (i < candles.length && candles[i].time + barMs <= T) i++; return i; };
}

// ── Market label, hour by hour, as the live bot would have set it ────────────
const oldConsensus = (d, h4, h1, up) => {
  const bear = [d, h4, h1].filter(x => x === "bear").length;
  const bull = [d, h4, h1].filter(x => x === "bull").length;
  return bear === 3 || (bear === 2 && up >= 0.55) ? "bear" : bull >= 2 ? "bull" : "sideways";
};

export function labelHours(btc1h, btc1d, hours) {
  const btc4h = to4h(btc1h);
  const d = cursor(btc1d, 24 * HOUR), h4 = cursor(btc4h, 4 * HOUR), h1 = cursor(btc1h, HOUR);
  const state = { logRegimeDetails: false };
  let fixed = null, old = null, daily = null, dailyEnd = -1;
  const out = new Map();
  for (const T of hours) {
    const de = d(T), e4 = h4(T), e1 = h1(T);
    if (de < 200) continue;
    if (de !== dailyEnd) { daily = detectRegime(btc1d.slice(Math.max(0, de - 500), de), state); dailyEnd = de; }
    const b4 = compute4hBias(btc4h.slice(Math.max(0, e4 - 60), e4), { ema });
    const b1 = compute4hBias(btc1h.slice(Math.max(0, e1 - 60), e1), { ema, separationPct: 0.0015 });
    const step = (label, prev) => {
      const h = applyRegimeHysteresis(label, prev, { confirmations: 1, now: T });
      return { label: h.label, pendingLabel: h.pendingLabel, pendingCount: h.pendingCount, labelCommittedAt: h.committedAt };
    };
    fixed = step(buildRegimeConsensus(daily.label, b4, b1, daily.markovProb).label, fixed);
    old = step(oldConsensus(daily.label, b4, b1, daily.markovProb), old);
    out.set(T, { fixed: fixed.label, old: old.label });
  }
  return out;
}

// ── Entries ──────────────────────────────────────────────────────────────────
/** The live gates that need only 1h/4h candles. Returns a group name or null. */
export function gate(c, regime) {
  if (c.setupType === "liquidity-trap" &&
      !isConfirmedSweep({ candles: c._candles1h, srLevels: c._srLevels, direction: c.signal, atrVal: c.atrVal }).confirmed) return null;
  if (applySyncFilters(c, { regimeLabel: regime }).blockReason) return null;
  if (!checkMinRR(c).allowed) return null;
  if (c.setupType === "mean-reversion") return regime === "sideways" && c.score >= 4.5 ? "mr" : null;
  if (regime === "sideways" || c.score < MR_PRIMARY_THRESHOLD) return null;
  if (c.signal === "short" && regime !== "bear") return null;
  return c.setupType === "momentum" ? "momentum-off" : "trend";
}

/** Plain bear/bull price patterns, independent of the bot's scoring. */
export function patterns(win, win4, regime) {
  if (regime === "sideways" || win4.length < 60 || win.length < 120) return [];
  const closes = win.map(c => c.close);
  const c4 = win4.map(c => c.close);
  const n = closes.length - 1;
  const e20 = ema(closes, 20)[n], e50 = ema(closes, 50);
  const f = ema(c4, 20).at(-1), s = ema(c4, 50).at(-1);
  const short = regime === "bear";
  if (short ? f >= s : f <= s) return [];
  const last = win[n], prev = win[n - 1];
  const A = atr(win.map(c => c.high), win.map(c => c.low), closes, 14);
  if (!(A > 0)) return [];
  const dir = short ? -1 : 1;
  const base = {
    signal: short ? "short" : "long", setupType: "trend", price: last.close, atrVal: A,
    sl: last.close - dir * A * ATR_SL_MULT, tp: last.close + dir * A * 5.5, score: 5
  };
  const out = [];
  const past = win.slice(n - BREAKDOWN_LOOKBACK, n);
  const broke = short ? last.close < Math.min(...past.map(c => c.low)) : last.close > Math.max(...past.map(c => c.high));
  if (broke) out.push([short ? "breakdown" : "breakout", base]);
  const touched = [n - 1, n - 2, n - 3].some(i => (short ? win[i].high >= e50[i] : win[i].low <= e50[i]));
  const turned = short
    ? last.close < e20 && last.close < last.open && last.close < prev.low
    : last.close > e20 && last.close > last.open && last.close > prev.high;
  if (touched && turned) out.push([short ? "bounce" : "dip", base]);
  return out;
}

/** A year of 15m candles as plain numbers: about a tenth of the memory of objects. */
const FIELDS = ["time", "open", "high", "low", "close", "volume"];
export function pack(candles) {
  const out = new Float64Array(candles.length * 6);
  candles.forEach((c, i) => FIELDS.forEach((f, k) => { out[i * 6 + k] = c[f]; }));
  return out;
}
export function unpack(a) {
  const out = new Array(a.length / 6);
  for (let i = 0; i < out.length; i++) {
    const o = i * 6;
    out[i] = { time: a[o], open: a[o + 1], high: a[o + 2], low: a[o + 3], close: a[o + 4], volume: a[o + 5] };
  }
  return out;
}

/** Lets the web server answer; without it the service looks dead for half an hour. */
const breathe = () => new Promise(r => setImmediate(r));

/** packed: symbol → pack(15m candles). Only one coin is unpacked at a time. */
export async function collect(packed, labels, btc15, log = () => {}, { tradesOnly = false, divergences = false, depths = false } = {}) {
  const coins = new Map();
  for (const [k, v] of packed) { coins.set(k, aggregate(unpack(v), 4, BAR)); await breathe(); }
  // Cross-coin context first: each coin's 7-day return rank, and breadth.
  const ret = new Map();  // T → [[symbol, ret, aboveMA200]]
  for (const [sym, c] of coins) {
    const ma = sma(c.map(x => x.close), 200);
    for (let i = 200; i < c.length; i++) {
      const T = c[i].time + HOUR;
      if (!labels.has(T)) continue;
      if (!ret.has(T)) ret.set(T, []);
      ret.get(T).push([sym, c[i].close / c[i - 168].close - 1, c[i].close > ma[i]]);
    }
  }
  const context = (T, sym) => {
    const rows = ret.get(T) || [];
    const me = rows.find(r => r[0] === sym);
    if (!me || rows.length < 15) return { rank: null, breadth: null };
    return {
      rank: rows.filter(r => r[1] < me[1]).length / (rows.length - 1),
      breadth: rows.filter(r => r[2]).length / rows.length
    };
  };

  const events = [];
  let done = 0;
  for (const [sym, c] of coins) {
    const c4 = to4h(c);
    const fine = addAtr(unpack(packed.get(sym)));
    const end4 = cursor(c4, 4 * HOUR);
    const endFine = cursor(fine, BAR);
    const end15 = cursor(btc15, BAR);
    const busy = {};
    const end1 = (t) => { // hourly candles closed at t; trades look back, so not a cursor
      let a = 0, b = c.length;
      while (a < b) { const m = (a + b) >> 1; if (c[m].time + HOUR <= t) a = m + 1; else b = m; }
      return a;
    };
    const at = new Map(fine.map((x, k) => [x.time, k]));
    const memo = new Map();
    const checker = (dir, setup) => (T) => {
      const key = `${dir}|${setup === "mean-reversion"}|${T}`;
      if (!memo.has(key)) {
        const k = at.get(T);
        memo.set(key, k !== undefined && assessPosition(dir, setup, fine.slice(Math.max(0, k + 1 - CHECK_BARS), k + 1)).invalid);
      }
      return memo.get(key);
    };
    for (let i = WARMUP; i < c.length - 2; i++) {
      if (i % 50 === 0) await breathe();
      const T = c[i].time + HOUR;
      const e4 = end4(T), e15 = end15(T);
      const label = labels.get(T)?.fixed;
      if (tradesOnly && !divergences && (label === "sideways" ? busy.own > T : busy.trend > T && busy["momentum-off"] > T)) continue;
      if (!label || c[i + 1].time !== T) continue; // skip gaps in the data
      const win = c.slice(i - WARMUP + 1, i + 1);
      const win4 = c4.slice(Math.max(0, e4 - 200), e4);
      const start = endFine(T); // first 15m bar that opens after the signal
      if (fine[start]?.time !== T) continue;
      const future = fine.slice(start, start + MAX_HOLD * 4);
      const free = (g) => !(busy[g] > T);
      // Every variant of a group shares the same entries, so they are compared
      // like for like; the coin is busy until today's rules would have exited.
      const push = (group, cand, results, base) => {
        busy[group] = T + (base?.hours || 1) * HOUR;
        events.push({ group, t: T, sym, regime: label, signal: cand.signal, score: cand.score, setup: cand.setupType, tags: indicatorsOf(cand.reasons), ...context(T, sym), ...results });
      };

      for (const [name, cand] of tradesOnly ? [] : patterns(win, win4, label)) {
        if (!free(name)) continue;
        const r = simTrend(cand, future);
        push(name, cand, { today: r.net }, r);
      }

      // One trade by the live rules, with everything the chart shows at that moment.
      const measure = (group, cand) => {
        const check = checker(cand.signal, cand.setupType), dir = sideOf(cand);
        const old = simTrend(cand, future, { check });
        const now = simTrend(cand, future, { check, avgDown: (t, price) => averageDownCheck(cand.signal, c.slice(Math.max(0, end1(t) - 100), end1(t)), price).ok });
        const near15 = fine.slice(Math.max(0, start - 200), start);
        const agrees = (xs) => macd(xs.map(x => x.close)).histogram * dir > 0;
        const fib = fibRetrace(cand.signal, win);
        const left = start + Math.round(now.hours * 4);
        const waiting = divergences && simTrend(cand, future, { check, limit: true, avgDown: (t, price) => averageDownCheck(cand.signal, c.slice(Math.max(0, end1(t) - 100), end1(t)), price).ok });
        const waits = depths && orderDepths(cand, win, win4, future[0].open);
        const [deeper, runners] = [false, true].map(runner => depths && waits.map(d => {
          if (d === null) return null;
          const r = simTrend(cand, future, { check, runner, limit: d, avgDown: (t, price) => averageDownCheck(cand.signal, c.slice(Math.max(0, end1(t) - 100), end1(t)), price).ok });
          return r && { net: r.net, held: r.wait + r.hours };
        }));
        push(group, cand, {
          ...(depths ? { deeper, runners } : {}),
          ...(divergences ? { limit: waiting && { net: waiting.net, held: waiting.wait + waiting.hours }, div1h: !!rsiDivergence(cand.signal, win.slice(-120)), div15: !!rsiDivergence(cand.signal, near15, { side: 3, fresh: 8 }) } : {}),
          ...(divergences ? { timed: timedTrade(cand, near15, future, check) } : {}),
          ...levelsNear(cand, win, win4), reason: now.reason, held: now.hours,
          after: afterExit(cand.signal, now.exit, cand.atrVal, fine.slice(left, left + WATCH_HOURS * 4)),
          old: old.net, once: simTrend(cand, future, { check, avgDown: () => false }).net, now: now.net, averaged: now.averaged,
          m15: agrees(near15), m30: agrees(aggregate(near15, 2, BAR)), fib: fib !== null && fib >= 0.382 && fib <= 0.618
        }, now);
      };

      // RSI divergence, in every market. These trade against the last move, so the
      // 15m position check (momentum against us) would close them at once: only
      // their own stop, targets and age end them, and nothing is added.
      if (divergences) {
        const near15 = fine.slice(Math.max(0, start - 200), start), price = win.at(-1).close, one = { avgDown: () => false };
        const A = atr(win.slice(-100).map(x => x.high), win.slice(-100).map(x => x.low), win.slice(-100).map(x => x.close), 14);
        for (const signal of A > 0 ? ["long", "short"] : []) {
          const hour = rsiDivergence(signal, win.slice(-120)), quarter = rsiDivergence(signal, near15, { side: 3, fresh: 8 });
          const timed = hour && (quarter || brokeSwing(signal, near15));
          for (const [name, div, on] of [["div-both", hour, timed], ["div-1h", hour, hour], ["div-15m", quarter, quarter]]) {
            if (!on || !free(name)) continue;
            const cand = divergenceTrade(signal, div, price, A);
            const now = cand && simTrend(cand, future, one);
            if (!now) continue;
            const w = simTrend(cand, future, { ...one, limit: true }), dir = sideOf(cand), fib = fibRetrace(signal, win);
            const agrees = (xs) => macd(xs.map(x => x.close)).histogram * dir > 0;
            push(name, cand, {
              ...levelsNear(cand, win, win4), reason: now.reason, held: now.hours, now: now.net, base: now.net,
              limit: w && { net: w.net, held: w.wait + w.hours }, div1h: !!hour, div15: !!quarter,
              m15: agrees(near15), m30: agrees(aggregate(near15, 2, BAR)), fib: fib !== null && fib >= 0.382 && fib <= 0.618
            }, now);
          }
        }
        if (label === "sideways" ? busy.own > T : busy.trend > T && busy["momentum-off"] > T) continue;
      }

      // Sideways idea: Bitcoin is flat, but this coin trends by itself. Scored and
      // gated exactly as a bull/bear trade, using the coin's own direction.
      if (label === "sideways" && free("own")) {
        const own = compute4hBias(win4.slice(-60), { ema });
        if (own !== "sideways" && own === compute4hBias(win.slice(-60), { ema, separationPct: 0.0015 })) {
          const o = scoreFromData(sym, win, win4, { label: own }, { dynamicWeights: {}, signalStats: {}, disabledSignals: [] });
          if (tradesOnly) { if (o && ["trend", "momentum-off"].includes(gate(o, own))) measure("own", o); }
          else if (o && gate(o, own) === "trend") {
            const today = simTrend(o, future);
            push("own", o, { today: today.net, beTp: simTrend(o, future, { beAt: "tp1" }).net }, today);
          }
        }
      }

      if (tradesOnly && label === "sideways") continue;
      const cand = scoreFromData(sym, win, win4, { label }, { dynamicWeights: {}, signalStats: {}, disabledSignals: [] });
      const group = cand && gate(cand, label);
      if (!group || !free(group)) continue;
      if (tradesOnly) { measure(group, cand); continue; }
      if (group === "mr") {
        cand.mrRange = analyzeRange(win);
        const old = simTrend(cand, future);
        const market = simMr(cand, future, { limit: false });
        const limit = simMr(cand, future, { limit: true });
        const free = simMr(cand, future, { limit: false, free: true });
        push(group, cand, {
          base: market?.net ?? null, gross: free?.net ?? null, right: firstMove(cand, future), back: market && cameBack(cand, future, market),
          live: limit && { net: limit.net, hours: limit.hours, wait: limit.wait }, old: old.net, market: market?.net ?? null, limit: limit?.net ?? null,
          checked: simMr(cand, future, { limit: false, check: checker(cand.signal, cand.setupType) })?.net ?? null,
          ranging: checkCoinRange(cand.mrRange).ok,
          shock: detectBtcShock(btc15.slice(Math.max(0, e15 - 60), e15)).shock
        }, old);
      } else {
        const today = simTrend(cand, future);
        const fixed = simTrend(cand, future, { beAt: "tp1", check: checker(cand.signal, cand.setupType) });
        push(group, cand, {
          base: today.net, gross: simTrend(cand, future, { free: true }).net, right: firstMove(cand, future), back: cameBack(cand, future, today),
          fixed: { net: fixed.net, hours: fixed.hours, wait: 0 }, reversed: simTrend(reverse(cand), future).net,
          live: { net: today.net, hours: today.hours, wait: 0 }, today: today.net,
          be1: simTrend(cand, future, { beAt: "1atr" }).net,
          beTp: simTrend(cand, future, { beAt: "tp1" }).net,
          noTighten: simTrend(cand, future, { earlyTighten: false }).net,
          checked: simTrend(cand, future, { check: checker(cand.signal, cand.setupType) }).net,
          room: simTrend(cand, future, { beAt: "tp1", earlyTighten: false }).net
        }, today);
      }
    }
    done++;
    log(`Tested ${done}/${coins.size} coins (${sym}), ${events.length} trades so far, memory ${Math.round(process.memoryUsage().rss / 1048576)} MB`);
  }
  return events;
}

/**
 * Both bots together: one shared account, trades taken in the order they appear,
 * with the live limits (open positions, 7 per side, 60% of the account per
 * side, 2 per coin group; share per trade as at its first fill). Together
 * the services scan every coin about every 20 minutes, so an hourly signal is
 * seen by one of them whichever it is; the main bot alone would need over an hour.
 */
export function replayShared(events) {
  const HOLD = (e) => e.t + (e.live.wait + e.live.hours) * HOUR;
  const queue = events.filter(e => (e.group === "trend" || e.group === "mr") && e.live)
    .sort((a, b) => a.t - b.t || b.score - a.score);
  const state = { cash: 1, positions: {} }; // account = 1, so exposure is a share of it
  const share = (e) => 0.1 * (e.score >= 8 ? 6 : e.score >= 7 ? 5 : e.score >= 6 ? 4 : e.score >= 5 ? 3 : 2) * (e.group === "mr" ? 0.65 : 0.4);
  const taken = [];
  const refused = {};
  const no = (why) => { refused[why] = (refused[why] || 0) + 1; };
  for (const e of queue) {
    for (const [sym, p] of Object.entries(state.positions)) if (p.until <= e.t) delete state.positions[sym];
    if (state.positions[e.sym]) { no("coin already open"); continue; }
    if (Object.keys(state.positions).length >= MAX_POSITIONS) { no("all slots full"); continue; }
    const c = checkCorrelationExposure({ symbol: e.sym, signal: e.signal }, state);
    if (!c.allowed) { no(c.reason.startsWith("cluster") ? "coin group full" : "too much on one side"); continue; }
    state.positions[e.sym] = { symbol: e.sym, direction: e.signal, notional: 0, entryPrice: 0, size: 0, effectiveExposure: share(e), until: HOLD(e) };
    taken.push({ ...e, done: HOLD(e) });
  }
  let sum = 0, peak = 0, drop = 0;
  for (const e of [...taken].sort((a, b) => a.done - b.done)) {
    sum += e.live.net; peak = Math.max(peak, sum); drop = Math.max(drop, peak - sum);
  }
  return { taken, refused, sum, drop };
}

// ── Report ───────────────────────────────────────────────────────────────────
const pick = (evs, key) => evs.filter(e => Number.isFinite(e[key])).map(e => ({ t: e.t, v: e[key] }));
const usd = (pct) => `${pct < 0 ? "-" : "+"}$${Math.abs(pct * 10).toFixed(2)}`; // per $1,000 position

export function line(name, xs) {
  if (!xs.length) return `  ${name.padEnd(46)} no trades`;
  const v = xs.map(x => x.v);
  const win = (100 * v.filter(x => x > 0).length / v.length).toFixed(0);
  return `  ${name.padEnd(46)} trades ${String(v.length).padStart(5)}  won ${win.padStart(3)}%  average ${usd(mean(v))}`;
}
function versus(title, ideaName, idea, todayName, today) {
  if (!idea.length || !today.length) return [`\n${title}`, line(ideaName, idea), line(todayName, today), "  → TOO FEW TRADES"];
  const r = verdict(idea, today);
  return [
    `\n${title}`, line(ideaName, idea), line(todayName, today),
    `  → ${r.word}: ${usd(r.diff)} per trade (likely range ${usd(r.lo)} to ${usd(r.hi)}; first half ${usd(r.first)}, second half ${usd(r.second)})`
  ];
}

/**
 * A slower idea with academic support: once a week, buy the coins that rose most
 * and short those that fell most, equal amounts, so the market's direction cancels
 * out. One result per week, per $1,000 of total position, all costs charged as if
 * everything were replaced every week. Funding is not included.
 */
export function weeklyStrength(packed, from, to, lookbackDays, share = 0.2) {
  const DAY = 24 * HOUR, WEEK = 7 * DAY;
  const closes = new Map();
  for (const [sym, a] of packed) {
    const m = new Map();
    for (let o = 0; o < a.length; o += 6) if ((a[o] + BAR) % DAY === 0) m.set(a[o] + BAR, a[o + 4]);
    closes.set(sym, m);
  }
  const out = [];
  for (let T = Math.ceil(from / WEEK) * WEEK; T + WEEK <= to; T += WEEK) {
    const rows = [];
    for (const m of closes.values()) {
      const past = m.get(T - lookbackDays * DAY), now = m.get(T), next = m.get(T + WEEK);
      if (past && now && next) rows.push([now / past - 1, next / now - 1]);
    }
    if (rows.length < 15) continue;
    rows.sort((a, b) => a[0] - b[0]);
    const k = Math.floor(rows.length * share);
    const gross = (mean(rows.slice(-k).map(x => x[1])) - mean(rows.slice(0, k).map(x => x[1]))) / 2;
    out.push({ t: T, v: (gross - 2 * (TAKER + SLIP)) * 100 });
  }
  return out;
}

/**
 * Sideways ideas that do not need the market to move. Every day at 00:00 UTC, if
 * the label is sideways: rank the coins, hold the top and bottom 20% in equal
 * amounts against each other until the next day; otherwise hold nothing.
 *   follow  long the strongest, short the weakest
 *   fade    the opposite: bet that yesterday's extremes come back
 * One result per sideways day, per $1,000 in total. Costs are charged on what is
 * really bought and sold; leaving is charged to the day before.
 */
export function sidewaysBasket(packed, labels, from, to, { lookbackDays, fade = false, share = 0.2 }) {
  const DAY = 24 * HOUR, COST = TAKER + SLIP;
  const closes = new Map();
  for (const [sym, a] of packed) {
    const m = new Map();
    for (let o = 0; o < a.length; o += 6) if ((a[o] + BAR) % DAY === 0) m.set(a[o] + BAR, a[o + 4]);
    closes.set(sym, m);
  }
  const out = [];
  let held = new Map();
  const trade = (next) => {
    let moved = 0;
    for (const sym of new Set([...held.keys(), ...next.keys()])) moved += Math.abs((next.get(sym) || 0) - (held.get(sym) || 0));
    held = next;
    return moved * COST * 100;
  };
  for (let T = Math.ceil(from / DAY) * DAY; T + DAY <= to; T += DAY) {
    const rows = [];
    if (labels.get(T)?.fixed === "sideways") {
      for (const [sym, m] of closes) {
        const past = m.get(T - lookbackDays * DAY), now = m.get(T), next = m.get(T + DAY);
        if (past && now && next) rows.push([sym, now / past - 1, next / now - 1]);
      }
    }
    if (rows.length < 15) {
      if (held.size) out.at(-1).v -= trade(new Map());
      continue;
    }
    rows.sort((a, b) => a[1] - b[1]);
    const k = Math.floor(rows.length * share);
    const target = new Map(), w = (fade ? -1 : 1) / (2 * k);
    let gross = 0;
    for (const x of rows.slice(-k)) { target.set(x[0], w); gross += w * x[2]; }
    for (const x of rows.slice(0, k)) { target.set(x[0], -w); gross -= w * x[2]; }
    out.push({ t: T, v: gross * 100 - trade(target) });
  }
  if (held.size) out.at(-1).v -= trade(new Map());
  return out;
}

/** Does it make money at all? Same rule as above, compared with doing nothing. */
export function versusZero(name, xs) {
  if (!xs.length) return [line(name, xs)];
  const r = verdict(xs, xs.map(x => ({ t: x.t, v: 0 })));
  const word = { BETTER: "MAKES MONEY", WORSE: "LOSES MONEY" }[r.word] || r.word;
  return [line(name, xs), `  → ${word} (likely range ${usd(r.lo)} to ${usd(r.hi)}; first half ${usd(r.first)}, second half ${usd(r.second)})`];
}

const pct = (xs) => { const v = xs.filter(x => x !== null && x !== undefined); return v.length ? `${(100 * mean(v)).toFixed(0)}%` : "-"; };

/**
 * Where the money goes, by a fixed rule and only with proof: on random prices small
 * lucky differences otherwise look like a cause. Takes { t, base, gross, right }.
 */
export function cause(evs) {
  const proven = (key, zero = 0) => {
    const xs = evs.filter(e => Number.isFinite(e[key])).map(e => ({ t: e.t, v: e[key] - zero }));
    return verdict(xs, xs.map(x => ({ t: x.t, v: 0 }))).word;
  };
  const net = proven("base"), gross = proven("gross"), right = proven("right", 0.5);
  if (net === "BETTER") return "MAKES MONEY";
  if (gross === "BETTER") return "FEES: a real edge before costs, nothing proven after them";
  if (right === "BETTER") return "EXIT: enters in the right direction, then gives it back";
  if (right === "WORSE") return "ENTRY: enters in the wrong direction";
  return "NO EDGE: the entry is no better than a coin toss";
}

/** Each indicator against the other trades of the same market and direction. */
export function indicatorTable(events, minTrades = MIN_TRADES) {
  const side = (e) => `${e.regime} ${e.signal}`;
  const out = [];
  for (const s of new Set(events.map(side))) {
    const group = events.filter(e => side(e) === s && Number.isFinite(e.base));
    for (const tag of new Set(group.flatMap(e => e.tags))) {
      const w = pick(group.filter(e => e.tags.includes(tag)), "base");
      const o = pick(group.filter(e => !e.tags.includes(tag)), "base");
      if (w.length < minTrades || o.length < minTrades) continue;
      out.push({ side: s, tag, n: w.length, avg: mean(w.map(x => x.v)), ...verdict(w, o) });
    }
  }
  return out;
}

/**
 * Which plays and indicators fail, why, and does removing them help?
 * Suspects are named on the RECENT year only. Every fix is then judged on the
 * EARLIER year, which played no part in choosing it: on the same year, removing
 * the losers would "work" even with random numbers.
 */
export function diagnose(events, cut) {
  const recent = events.filter(e => e.t >= cut), early = events.filter(e => e.t < cut);
  const L = ["\n8. WHICH PLAYS FAIL, AND WHY",
    "  right = price moved 1 ATR our way before 1 ATR against us (a coin toss gives 50%)",
    "  back  = of the trades stopped out, how many then reached the first target within 48h anyway"];
  const play = (e) => `${e.setup} ${e.signal}, ${e.regime}${e.group === "momentum-off" ? " (off)" : ""}`;
  const plays = [...new Set(events.filter(e => e.tags && Number.isFinite(e.base)).map(play))].sort();
  for (const name of plays) {
    L.push(`  ${name}`);
    for (const [year, evs] of [["recent year", recent], ["year before", early]]) {
      const x = evs.filter(e => Number.isFinite(e.base) && play(e) === name);
      if (!x.length) { L.push(`    ${year}: no trades`); continue; }
      const net = mean(x.map(e => e.base)), gross = mean(x.map(e => e.gross)), right = x.map(e => e.right).filter(v => v !== null);
      L.push(`    ${year}: trades ${String(x.length).padStart(5)}  after costs ${usd(net)}  before costs ${usd(gross)}  right ${pct(right)}  back ${pct(x.map(e => e.back))}` +
        (x.length < MIN_TRADES ? "  too few trades" : `  → ${cause(x)}`));
    }
  }

  L.push("\n9. WHICH INDICATORS FAIL (each against the other trades of the same market and direction)");
  const bad = new Set();
  for (const [group, title] of [["trend", "Bull and bear trades"], ["mr", "Sideways trades"]]) {
    const now = indicatorTable(recent.filter(e => e.group === group));
    const then = new Map(indicatorTable(early.filter(e => e.group === group)).map(x => [`${x.side}|${x.tag}`, x]));
    L.push(`  ${title}: ${now.length} indicators with enough trades`);
    for (const x of now.sort((a, b) => a.diff - b.diff)) {
      const y = then.get(`${x.side}|${x.tag}`);
      if (group === "trend" && x.word === "WORSE") bad.add(`${x.side}|${x.tag}`);
      const word = !y ? "no check possible" : x.word === "WORSE" && y.word === "WORSE" ? "BAD IN BOTH YEARS"
        : x.word === "BETTER" && y.word === "BETTER" ? "GOOD IN BOTH YEARS"
        : Math.sign(x.diff) === Math.sign(y.diff) ? "same direction, not proven" : "flipped: luck";
      L.push(`    ${`${x.tag} (${x.side})`.padEnd(48)} ${String(x.n).padStart(5)} trades  recent ${usd(x.diff)}  before ${y ? usd(y.diff) : "-"}  → ${word}`);
    }
  }

  L.push("\n10. DO THE FIXES WORK? (chosen on the recent year, judged only on the year before)");
  const tr = early.filter(e => e.group === "trend");
  const hit = (e) => e.tags.some(t => bad.has(`${e.regime} ${e.signal}|${t}`));
  const kept = tr.filter(e => !hit(e));
  const fixed = (xs) => xs.map(e => ({ t: e.t, v: e.fixed.net }));
  L.push(`  Indicators that failed in the recent year: ${[...bad].map(b => b.split("|").reverse().join(" in ")).join(", ") || "none"}`);
  if (bad.size) L.push(...versus("Fix 1: skip trades with a failed indicator", "kept", pick(kept, "base"), "skipped", pick(tr.filter(hit), "base")));
  L.push(...versus("Fix 2: stop to entry only after the first target", "fix", pick(tr, "beTp"), "before", pick(tr, "base")));
  L.push(...versus("Fix 3: close when the indicators turn (live now)", "fix", pick(tr, "checked"), "before", pick(tr, "base")));
  L.push(...versus("Fix 2 and 3 together", "fix", fixed(tr), "before", pick(tr, "base")));
  L.push(...versus("Fix 4: skip scores of 8 and more", "kept", pick(tr.filter(e => e.score < 8), "base"), "skipped", pick(tr.filter(e => e.score >= 8), "base")));
  L.push("\nDoes any version make money after costs?");
  L.push(...versusZero("today's rules", pick(tr, "base")));
  L.push(...versusZero("fixes 2 and 3", fixed(tr)));
  L.push(...versusZero("fixes 1, 2 and 3", fixed(kept)));
  L.push(...versusZero("fixes 1, 2, 3 and 4", fixed(kept.filter(e => e.score < 8))));
  for (const reg of ["bull", "bear"]) L.push(...versusZero(`fixes 2 and 3, ${reg} only`, fixed(tr.filter(e => e.regime === reg))));
  L.push(...versusZero("doing the opposite of every signal", pick(tr, "reversed")));

  L.push("\nBoth bots together, year before (one account, live limits, no Claude)");
  const account = (name, evs) => {
    const r = replayShared(evs);
    const v = r.taken.map(e => ({ t: e.t, v: e.live.net }));
    L.push(line(name, v), `    total ${usd(r.sum)} for the year, worst drop $${(r.drop * 10).toFixed(0)}, with $1,000 in every trade`);
  };
  account("today's rules, with sideways trades", early);
  account("today's rules, sideways paused", tr);
  account("all fixes, sideways paused", kept.filter(e => e.score < 8).map(e => ({ ...e, live: e.fixed })));
  return L;
}

export function report(allEvents, allLabels, btc1h, all) {
  // Sections 1-7 repeat the earlier tests on the year they have not seen.
  const cut = Math.floor((all.from + all.to) / 2);
  const events = allEvents.filter(e => e.t < cut);
  const labels = new Map([...allLabels].filter(([T]) => T < cut));
  const info = { ...all, to: cut };
  const L = [
    "=== STRATEGY RESEARCH ===",
    `${info.coins} coins, ${new Date(info.from).toISOString().slice(0, 10)} to ${new Date(info.to).toISOString().slice(0, 10)}`,
    "Averages are per $1,000 of position, after fees and slippage.",
    `BETTER/WORSE needs ${MIN_TRADES}+ trades per side, a 95% range clear of zero, and the same sign in both halves of the year.`,
    "About 17 ideas are tested, so expect roughly one false alarm.",
    "The coins are today's most traded ones: those that died are missing, which flatters the past, longs above all.",
    `Sections 1-7 use only this year. Sections 8-10 also use the recent year, up to ${new Date(all.to).toISOString().slice(0, 10)}.`
  ];

  // 1. Regime fix
  const idx = new Map(btc1h.map((c, i) => [c.time + HOUR, i]));
  const fwd = (T) => { const i = idx.get(T); return btc1h[i + 24] ? (btc1h[i + 24].close / btc1h[i].close - 1) * 100 : NaN; };
  const hours = [...labels.keys()].filter(T => idx.has(T));
  L.push("\n1. MARKET LABEL: what BTC did in the next 24h");
  for (const [v, name] of [["old", "before the fix"], ["fixed", "after the fix"]]) {
    for (const lab of ["bull", "sideways", "bear"]) {
      const hs = hours.filter(T => labels.get(T)[v] === lab);
      const f = hs.map(fwd).filter(Number.isFinite);
      L.push(`  ${name.padEnd(15)} ${lab.padEnd(9)} ${(100 * hs.length / hours.length).toFixed(0).padStart(3)}% of the time   BTC ${mean(f) >= 0 ? "+" : ""}${mean(f).toFixed(2)}%`);
    }
  }
  const changed = hours.filter(T => labels.get(T).old !== labels.get(T).fixed);
  L.push(`  Label differs ${(100 * changed.length / hours.length).toFixed(1)}% of the time`);

  // 2. Trend
  const tr = events.filter(e => e.group === "trend");
  L.push("\n2. BULL AND BEAR TRADES (today's rules)");
  for (const reg of ["bull", "bear"]) for (const s of ["long", "short"]) {
    const x = tr.filter(e => e.regime === reg && e.signal === s);
    if (x.length) L.push(line(`${reg} ${s}`, pick(x, "today")));
  }
  for (const s of new Set(tr.map(e => e.setup))) L.push(line(`setup: ${s}`, pick(tr.filter(e => e.setup === s), "today")));
  L.push(line("momentum (switched off in the live bot)", pick(events.filter(e => e.group === "momentum-off"), "today")));

  const base = pick(tr, "today");
  L.push("\n3. GIVE TRADES MORE ROOM (same entries, different stop)");
  L.push(...versus("Stop to breakeven only at +1 ATR", "idea", pick(tr, "be1"), "today (+0.5 ATR)", base));
  L.push(...versus("Stop to breakeven only at first take-profit", "idea", pick(tr, "beTp"), "today", base));
  L.push(...versus("Do not shrink the stop after 3h/6h", "idea", pick(tr, "noTighten"), "today", base));
  L.push(...versus("Both: full room until first take-profit", "idea", pick(tr, "room"), "today", base));

  L.push(...versus("Position check: close when the indicators turn against the trade", "with the check (live now)", pick(tr, "checked"), "without", base));

  L.push("\n4. ONLY TAKE SOME TRADES");
  const has = tr.filter(e => e.rank !== null);
  const split = (title, yes, f, no) => L.push(...versus(title, yes, pick(has.filter(f), "today"), no, pick(has.filter(e => !f(e)), "today")));
  const strong = (e) => (e.signal === "long" ? e.rank >= 0.7 : e.rank <= 0.3);
  const broad = (e) => (e.signal === "long" ? e.breadth >= 0.5 : e.breadth <= 0.5);
  split("Strength: buy the strongest 30%, short the weakest 30%", "strong/weak coins", strong, "all other coins");
  split("Breadth: most coins agree with the trade", "breadth agrees", broad, "breadth disagrees");
  split("Leverage: do score 7+ trades (5x-6x) deserve more?", "score 7+", e => e.score >= 7, "score 5 to 7");
  L.push("  By score:");
  for (const [a, b] of [[5, 6], [6, 7], [7, 8], [8, 99]]) L.push(line(`score ${a}${b < 99 ? ` to ${b}` : "+"}`, pick(tr.filter(e => e.score >= a && e.score < b), "today")));

  L.push("\n5. SIMPLE PATTERNS (not using the bot's scoring)");
  const g = (n) => pick(events.filter(e => e.group === n), "today");
  L.push(...versus("Bear: short the bounce instead of the breakdown", "bounce", g("bounce"), "breakdown", g("breakdown")));
  L.push(...versus("Bull: buy the dip instead of the breakout", "dip", g("dip"), "breakout", g("breakout")));

  const mr = events.filter(e => e.group === "mr");
  L.push("\n6. SIDEWAYS CHANGES THAT WENT LIVE ON 22 DEC (sideways trades are paused now)");
  L.push("  (the live 15-minute confirmation is not simulated)");
  const both = mr.filter(e => Number.isFinite(e.market));
  L.push(...versus("New exits and single entry (market orders)", "new", pick(both, "market"), "old", pick(both, "old")));
  L.push(...versus("Position check: close when the range breaks", "with the check (live now)", pick(both, "checked"), "without", pick(both, "market")));
  const mrSplit = (title, yes, f, no) => L.push(...versus(title, yes, pick(mr.filter(f), "market"), no, pick(mr.filter(e => !f(e)), "market")));
  mrSplit("Range check", "coins it allows", e => e.ranging, "coins it blocks");
  mrSplit("BTC shock pause", "calm BTC", e => !e.shock, "during a shock");
  L.push(...versus("Limit order at the range edge (filled ones only)", "limit", pick(mr, "limit"), "market", pick(mr, "market")));
  L.push(`  Limit orders filled: ${(100 * pick(mr, "limit").length / Math.max(1, mr.length)).toFixed(0)}%`);
  L.push("\n7. BOTH BOTS TOGETHER (one shared account, today's rules and position limits)");
  L.push("  (Claude's yes/no is not simulated, so the live bots will open fewer trades)");
  const both2 = replayShared(events);
  const months = Math.max(1, (info.to - info.from) / (30 * 24 * HOUR));
  const live = (f) => both2.taken.filter(f).map(e => ({ t: e.t, v: e.live.net }));
  L.push(line("all trades taken", live(() => true)));
  for (const reg of ["bull", "bear", "sideways"]) L.push(line(`  while the label was ${reg}`, live(e => e.regime === reg)));
  L.push(`  ${(both2.taken.length / months).toFixed(0)} trades a month, ${usd(both2.sum / months)} a month and a worst drop of $${(both2.drop * 10).toFixed(0)}, with $1,000 in every trade`);
  L.push(`  Not taken: ${Object.entries(both2.refused).map(([k, v]) => `${k} ${v}`).join(", ") || "none"}`);
  L.push(...diagnose(allEvents, cut));
  L.push("\n11. A SLOWER IDEA: each week buy the strongest 20% of coins, short the weakest 20% (both years, one line = one week)");
  for (const days of [7, 28]) if (all.weekly?.[days]) L.push(...versusZero(`strength over the last ${days} days`, all.weekly[days]));
  L.push("\n12. A STRATEGY FOR SIDEWAYS MARKETS (both years)");
  L.push("  Goes live only with MAKES MONEY: 60+ results, a range clear of zero, and a profit in both halves of the results.");
  const own = allEvents.filter(e => e.group === "own");
  L.push("\nCoins that trend by themselves while Bitcoin is flat");
  L.push(...versusZero("today's exits", pick(own, "today")));
  L.push(...versusZero("stop to entry only after the first target", pick(own, "beTp")));
  L.push("\nStrong against weak coins, one line = one sideways day");
  for (const [name, xs] of Object.entries(all.baskets || {})) L.push(...versusZero(name, xs));
  L.push("\n=== END OF RESEARCH ===");
  return L.join("\n");
}

/** Both years at once: none of these rules was picked by looking at results. */
export function tradesReport(events, info) {
  const day = (t) => new Date(t).toISOString().slice(0, 10);
  const L = [
    "=== TEST 2: HOW THE BOT BUILDS ITS TRADES ===",
    `Bull and bear trades, ${info.coins} coins, ${day(info.from)} to ${day(info.to)}. Averages per $1,000 of planned position, after costs.`,
    `BETTER/WORSE needs ${MIN_TRADES}+ trades per side, a 95% range clear of zero, and the same sign in both years.`,
    "Trades compared here share the same entries; the 15-minute position check is on in all of them."
  ];
  const now = pick(events, "now"), old = pick(events, "old");
  L.push(...versus("Average down once instead of adding to winners (live now)", "average down", now, "adding to winners (before)", old));
  L.push(...versus("Is the cheaper buy worth it?", "average down", now, "one entry, nothing else", pick(events, "once")));
  L.push(`  The cheaper buy happened in ${pct(events.map(e => (e.averaged ? 1 : 0)))} of trades`);
  const hit = events.filter(e => e.averaged);
  if (hit.length) L.push(...versus("Only the trades where it happened", "with the cheaper buy", pick(hit, "now"), "without it", pick(hit, "once")));
  for (const [title, key, yes, no] of [
    ["15-minute chart: momentum agrees with the trade", "m15", "agrees", "disagrees"],
    ["30-minute chart: momentum agrees with the trade", "m30", "agrees", "disagrees"],
    ["Fibonacci: enter only after a 38-62% pullback of the last 3 days' move", "fib", "in the zone", "outside it"],
    ["Support and resistance: a level close behind the trade", "back", "level behind", "no level behind"],
    ["Support and resistance: a level close in the way", "ahead", "level in the way", "free path"]
  ]) L.push(...versus(title, yes, pick(events.filter(e => e[key]), "now"), no, pick(events.filter(e => !e[key]), "now")));
  L.push("\nDoes it make money after costs?");
  L.push(...versusZero("all trades", now));
  for (const r of ["bull", "bear"]) L.push(...versusZero(r, pick(events.filter(e => e.regime === r), "now")));
  for (const [name, key] of [["15-minute agrees", "m15"], ["30-minute agrees", "m30"], ["Fibonacci zone", "fib"], ["level behind", "back"]]) L.push(...versusZero(name, pick(events.filter(e => e[key]), "now")));
  L.push("\nAFTER THE EXIT: did price first go 1 ATR further our way (too early) or 1 ATR back (right)? Luck gives 50%.");
  for (const reason of [...new Set(events.map(e => e.reason))].sort()) {
    const x = events.filter(e => e.reason === reason && e.after);
    if (x.length < MIN_TRADES) { L.push(`  ${reason.padEnd(24)} ${String(x.length).padStart(5)} exits  too few`); continue; }
    const v = x.map(e => ({ t: e.t, v: (e.after === "early" ? 1 : 0) - 0.5 }));
    const r = verdict(v, v.map(y => ({ t: y.t, v: 0 }))), share = (z) => `${(100 * (z + 0.5)).toFixed(0)}%`;
    L.push(`  ${reason.padEnd(24)} ${String(x.length).padStart(5)} exits  too early ${share(r.diff)}  (first half ${share(r.first)}, second half ${share(r.second)})  → ${{ BETTER: "TOO EARLY", WORSE: "RIGHT" }[r.word] || "no better than luck"}`);
  }
  const years = [...new Set(events.map(e => new Date(e.t).getUTCFullYear()))].filter(y => y >= 2025);
  L.push("\nBy year");
  for (const y of years) L.push(line(String(y), pick(events.filter(e => new Date(e.t).getUTCFullYear() === y), "now")));
  const zero = verdict(now, now.map(x => ({ t: x.t, v: 0 }))).word;
  const passed = zero === "BETTER" && years.every(y => mean(pick(events.filter(e => new Date(e.t).getUTCFullYear() === y), "now").map(x => x.v)) > 0);
  L.push("", passed
    ? "FINAL ANSWER, TEST 2: PASSED. Today's bull and bear trades made money after costs in every year, with proof."
    : "FINAL ANSWER, TEST 2: FAILED. Today's bull and bear trades have no proven profit after costs.");
  return { text: L.join("\n"), passed };
}

// ── Run ──────────────────────────────────────────────────────────────────────
async function finalTests(events, { coins, to, store, say }) {
  const { JUDGE_FROM, addNewData, combinedReport, decision, readTest1 } = await import("./combined-research.js");
  const judged = events.filter(e => e.group === "trend" && e.t >= JUDGE_FROM);
  const two = tradesReport(judged, { coins, from: JUDGE_FROM, to });
  say(two.text); // out first: the next step still needs the internet
  let three = { text: "TEST 3 DID NOT RUN", passed: null };
  try {
    three = combinedReport(events, await addNewData(events, { store, say }));
  } catch (err) { three.text += `: ${err.message}`; }
  return `${three.text}\n${decision(readTest1(), two.passed, three.passed)}\n=== END OF RESEARCH ===`;
}

async function simpleTest(events, { store, say }) {
  const { addNewData } = await import("./combined-research.js"), { simpleReport } = await import("./simple-research.js");
  await addNewData(events, { store, say });
  return `${await simpleReport(events)}\n=== END OF RESEARCH ===`;
}
async function lastTest(events, { store, say }) {
  const { addNewData } = await import("./combined-research.js"), { lastReport } = await import("./last-research.js");
  return `${await lastReport(events, await addNewData(events, { store, say }))}\n=== END OF RESEARCH ===`;
}

async function main() {
  // Railway checks /health on every service built from this repo.
  let status = "starting";
  const server = http.createServer((_, res) => { res.setHeader("Content-Type", "text/plain; charset=utf-8"); res.end(status); });
  server.listen(process.env.PORT || 8080);
  const say = (m) => { status = m; console.log(m); };
  // The host stopped the first real run twice without saying why.
  const started = Date.now();
  process.on("SIGTERM", () => {
    console.error(`RESEARCH STOPPED BY THE HOST after ${Math.round((Date.now() - started) / 60000)} min, ` +
      `memory ${Math.round(process.memoryUsage().rss / 1048576)} MB, at: ${status}`);
    process.exit(0); // 0: do not let the host start the whole download again
  });

  const now = Math.floor(Date.now() / HOUR) * HOUR;
  const from = now - MONTHS * 30 * 24 * HOUR;
  const since = from - (WARMUP + 5) * HOUR;
  const tickers = await getJson(`${API_BASE}/api/v5/market/tickers?instType=SWAP`);
  const symbols = tickers
    .filter(t => t.instId.endsWith("-USDT-SWAP"))
    .map(t => [t.instId, Number(t.volCcy24h) * Number(t.last)])
    .sort((a, b) => b[1] - a[1]).slice(0, COINS).map(x => x[0]);
  say(`Research started: ${symbols.length} coins, ${MONTHS} months. Nothing here can trade.`);

  const store = openStore();
  say(store.on ? "Storage found: only new prices are downloaded" : "No storage: downloading everything");
  const btc1d = await storedHistory(store, "BTC-USDT-SWAP", "1Dutc", 24 * HOUR, since - 520 * 24 * HOUR);
  const btc15 = await storedHistory(store, "BTC-USDT-SWAP", "15m", BAR, since);
  const btc1h = aggregate(btc15, 4, BAR);
  if (btc1h.length < WARMUP * 2 || btc1d.length < 250) throw new Error("not enough BTC history");
  const coins = new Map();
  for (const [i, s] of symbols.entries()) {
    try {
      const c = s === "BTC-USDT-SWAP" ? btc15 : await storedHistory(store, s, "15m", BAR, since);
      if (c.length >= (WARMUP + 30 * 24) * 4) coins.set(s, pack(c));
      say(`Ready ${i + 1}/${symbols.length} ${s}: ${Math.round(c.length / 96)} days${coins.has(s) ? "" : " (too new, skipped)"}`);
    } catch (err) { say(`Skipped ${s}: ${err.message}`); }
  }
  const hours = btc1h.map(c => c.time + HOUR).filter(T => T >= from);
  say("Labelling the market hour by hour...");
  const labels = labelHours(btc1h, btc1d, hours);
  const events = await collect(coins, labels, btc15, say, { tradesOnly: TRADES_ONLY, divergences: LAST, depths: SIMPLE });
  const text = SIMPLE ? await simpleTest(events, { store, say }) : LAST ? await lastTest(events, { store, say }) : TRADES_ONLY ? await finalTests(events, { coins: coins.size, to: now, store, say }) : report(events, labels, btc1h, {
    coins: coins.size, from, to: now,
    weekly: Object.fromEntries([7, 28].map(d => [d, weeklyStrength(coins, from, now, d)])),
    baskets: Object.fromEntries([
      ["follow the last 7 days", { lookbackDays: 7 }],
      ["follow the last 28 days", { lookbackDays: 28 }],
      ["fade yesterday's extremes", { lookbackDays: 1, fade: true }]
    ].map(([name, o]) => [name, sidewaysBasket(coins, labels, from, now, o)]))
  });
  status = text;
  for (const l of text.split("\n")) console.log(l);
  server.close();
  setTimeout(() => process.exit(0), 3000);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  main().catch(err => { console.error("RESEARCH FAILED:", err); process.exit(1); });
}
