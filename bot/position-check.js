// =============================================================================
// POSITION CHECK — "do the bot's own indicators still support this trade?"
//
// WATCH-ONLY: it never closes anything and never moves a stop. It notes when it
// WOULD have closed, then compares that with how the trade really ended.
//
// Works the same whichever service runs: the answer depends only on CLOSED 1h
// candles, and the position remembers the last candle checked. So the 5-minute
// runner normally checks each new candle first, the 15-minute main bot covers
// for it, and nothing is ever counted twice.
//
// The rules were chosen for how often they fire, never for profit (a stricter
// version that also needed both Ichimoku readings never fired before the stop).
// Two closed hours in a row:
//   trend trades      momentum (MACD) and price vs the 24h VWAP both point
//                     against the trade
//   sideways trades   the hour closes beyond the prior 3-day range, on the
//                     losing side (the range has broken)
// =============================================================================
import { fetchCandles } from "./market-data.js";
import { tradingFee } from "./friction.js";
import { macd, vwap } from "./indicators.js";
import { RANGE_LOOKBACK } from "./mean-reversion.js";

const HOUR = 3600000;
export const CHECK_BARS = 150;
const MIN_BARS = RANGE_LOOKBACK + 2;

/** Same test checkDCA uses to refuse adding to a trade: momentum AND value against it. */
function trendAgainst(direction, bars) {
  const closes = bars.map(c => c.close);
  const dir = direction === "long" ? 1 : -1;
  const value = vwap(bars.map(c => c.high), bars.map(c => c.low), closes, bars.map(c => c.volume), 24);
  return macd(closes).histogram * dir < 0 && (closes[closes.length - 1] - value) * dir < 0;
}

/** Pure. `closed` = closed 1h candles, oldest first. */
export function assessPosition(direction, setupType, closed) {
  if (!Array.isArray(closed) || closed.length < MIN_BARS) return { invalid: false, reason: "no-data" };
  if (setupType === "mean-reversion") {
    const range = closed.slice(-MIN_BARS, -2);
    const last2 = closed.slice(-2);
    const broken = direction === "long"
      ? last2.every(b => b.close < Math.min(...range.map(c => c.low)))
      : last2.every(b => b.close > Math.max(...range.map(c => c.high)));
    return { invalid: broken, reason: broken ? "range-broken" : "ok" };
  }
  const window = closed.slice(-CHECK_BARS);
  const against = trendAgainst(direction, window) && trendAgainst(direction, window.slice(0, -1));
  return { invalid: against, reason: against ? "indicators-against" : "ok" };
}

/** Result of closing everything still open at `price`, after all fees still due. */
function netIfClosed(pos, price) {
  const dir = pos.direction === "long" ? 1 : -1;
  const gross = Math.max((price - pos.entryPrice) * pos.size * dir, -(pos.notional || 0));
  return gross - (pos.entryFees || 0) - tradingFee(pos.size, price);
}

/** Runs once per closed hour per position. Returns true when newly flagged. */
export async function watchPosition(pos, price, { _fetchCandles = fetchCandles, now = Date.now() } = {}) {
  if (process.env.POSITION_CHECK === "off" || pos.watch?.flaggedAt) return false;
  const bar = Math.floor(now / HOUR) * HOUR - HOUR; // open time of the last closed hour
  // Both hours judged must have happened while the trade was open.
  if (bar - HOUR < new Date(pos.openedAt).getTime() || pos.watch?.bar === bar) return false;

  const candles = await _fetchCandles(pos.symbol, "1h", CHECK_BARS + 1);
  const closed = (candles || []).filter(c => c.time <= bar);
  // Candle not published yet: leave it for the next run of either service.
  if (closed.at(-1)?.time !== bar) return false;

  const result = assessPosition(pos.direction, pos.setupType, closed);
  pos.watch = { bar, reason: result.reason };
  if (!result.invalid) return false;
  Object.assign(pos.watch, {
    flaggedAt: new Date(now).toISOString(), price, ifClosed: netIfClosed(pos, price), actual: 0
  });
  console.log(`[POSITION CHECK] ${pos.symbol} ${pos.direction}: would close @$${price} (${result.reason}) for $${pos.watch.ifClosed.toFixed(2)}. Watch-only, nothing closed.`);
  return true;
}

/**
 * Called for every partial and final close. After a flag it adds up what the
 * rest of the trade really made; on the final close it scores the difference.
 */
export function settleWatch(pos, record, state, final) {
  const w = pos.watch;
  if (!w?.flaggedAt) return;
  w.actual += record.pnl;
  if (!final) return;
  const better = w.ifClosed - w.actual; // > 0: listening to the check was better
  record.positionCheck = {
    flaggedAt: w.flaggedAt, price: w.price, reason: w.reason,
    ifClosed: Number(w.ifClosed.toFixed(4)), actual: Number(w.actual.toFixed(4)), better: Number(better.toFixed(4))
  };
  const s = state.positionCheck || (state.positionCheck = { count: 0, better: 0, net: 0 });
  s.count++;
  if (better > 0) s.better++;
  s.net += better;
  console.log(`[POSITION CHECK] ${pos.symbol} closed: the check would have made $${w.ifClosed.toFixed(2)}, the bot made $${w.actual.toFixed(2)}`);
}

export function positionCheckSummary(state) {
  const s = state.positionCheck;
  if (!s?.count) return "Position check (watch-only): no finished cases yet";
  return `Position check (watch-only): ${s.count} finished, earlier close better in ${s.better}, ` +
    `total difference ${s.net >= 0 ? "+" : "-"}$${Math.abs(s.net).toFixed(2)}`;
}
