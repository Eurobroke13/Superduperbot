// =============================================================================
// POSITION CHECK — "do the bot's own indicators still support this trade?"
//
// When they do not, the trade is closed (exit reason "indicators-against" or
// "range-broken") and the coin rests for at least 4 hours, or it could be bought
// back and closed again all day.
//
// Only until the first take-profit. After that the stop is already at or past
// entry and trails behind price; a few long winners carry all of the bot's
// profit, and an ordinary 15-minute pullback must not cut them short.
//
// Works the same whichever service runs: the answer depends only on CLOSED 15m
// candles, and the position remembers the last candle checked. So the 5-minute
// runner normally checks each new candle within minutes, the 15-minute main bot
// covers for it, and nothing is ever counted twice. (Stops and targets are a
// separate matter: both services test those against the live price on every run.)
// Hourly candles were too slow: half of all past closes came within 2.75 hours.
//
// The rules were chosen for how often they fire, never for profit (a stricter
// version that also needed both Ichimoku readings never fired before the stop).
// Two closed 15m candles in a row:
//   trend trades      momentum (MACD) and price vs the 24h VWAP both point
//                     against the trade
//   sideways trades   the candle closes beyond the prior 3-day range, on the
//                     losing side (the range has broken)
// =============================================================================
import { fetchCandles } from "./market-data.js";
import { macd, vwap } from "./indicators.js";

const BAR = 15 * 60000;
const DAY = 96;                      // 15m candles in 24h
const MIN_BARS = 3 * DAY + 2;        // the 3-day range plus the two candles judged
export const CHECK_BARS = 299;       // OKX gives 300 per request, one still open

/** Same test checkDCA uses to refuse adding to a trade: momentum AND value against it. */
function trendAgainst(direction, bars) {
  const closes = bars.map(c => c.close);
  const dir = direction === "long" ? 1 : -1;
  const value = vwap(bars.map(c => c.high), bars.map(c => c.low), closes, bars.map(c => c.volume), DAY);
  return macd(closes).histogram * dir < 0 && (closes[closes.length - 1] - value) * dir < 0;
}

/** Pure. `closed` = closed 15m candles, oldest first. */
export function assessPosition(direction, setupType, closed) {
  const needed = setupType === "mean-reversion" ? MIN_BARS : DAY + 1;
  if (!Array.isArray(closed) || closed.length < needed) return { invalid: false, reason: "no-data" };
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

/** The first take-profit has been banked, so the trailing stop is in charge. */
export const firstTargetHit = (pos) => !!(pos.tpLevels?.tp1?.hit || pos.mrPlan?.meanHit);

/** Runs once per closed 15m candle per position. Returns an exit reason or null. */
export async function checkPosition(pos, { _fetchCandles = fetchCandles, now = Date.now() } = {}) {
  if (process.env.POSITION_CHECK === "false" || firstTargetHit(pos)) return null;
  const bar = Math.floor(now / BAR) * BAR - BAR; // open time of the last closed candle
  // Both candles judged must have happened while the trade was open.
  if (bar - BAR < new Date(pos.openedAt).getTime() || pos.checkedBar === bar) return null;

  const candles = await _fetchCandles(pos.symbol, "15m", CHECK_BARS + 1);
  const closed = (candles || []).filter(c => c.time <= bar);
  // Candle not published yet: leave it for the next run of either service.
  if (closed.at(-1)?.time !== bar) return null;

  pos.checkedBar = bar;
  const result = assessPosition(pos.direction, pos.setupType, closed);
  if (!result.invalid) return null;
  console.log(`[POSITION CHECK] ${pos.symbol} ${pos.direction}: ${result.reason}, closing`);
  return result.reason;
}
