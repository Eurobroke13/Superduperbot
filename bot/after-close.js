// =============================================================================
// AFTER CLOSE: was the exit too early, or right?
//
// For 48 hours after a trade closes, both bots follow the coin. One question,
// the same for every kind of exit: from the exit price, which came first, 1 ATR
// further in the trade's direction (too early) or 1 ATR the other way (right)?
// With no skill at all the answer is "too early" about half the time, so only a
// share clearly away from 50% says anything. (The easier question "did it reach
// the target later?" is misleading: over 48 hours prices reach almost anything.)
//
// It only collects evidence: nothing here changes a rule, and nothing is sent to
// Telegram. research.js asks the same question of two years of past prices.
// =============================================================================
import { fetchCandles } from "./market-data.js";

const HOUR = 3600000;
export const WATCH_HOURS = 48;

/** Pure. bars = 15m candles after the exit. "early", "right", or null = neither, or both in one candle. */
export function afterExit(direction, exitPrice, atr, bars) {
  const long = direction === "long";
  for (const b of bars) {
    const up = b.high >= exitPrice + atr, down = b.low <= exitPrice - atr;
    if (up && down) return null;
    if (up || down) return up === long ? "early" : "right";
  }
  return null;
}

export function watchAfterClose(state, pos, exitPrice, reason, now = Date.now()) {
  if (!(pos?.atrVal > 0) || !(exitPrice > 0)) return;
  state.afterClose = state.afterClose || [];
  state.afterClose.push({ symbol: pos.symbol, direction: pos.direction, exitPrice, atr: pos.atrVal, reason, closedAt: now, lookedAt: now });
  state.afterClose = state.afterClose.slice(-60);
}

/** Whichever bot runs first looks, at most once an hour per coin. */
export async function reviewClosed(state, { _fetchCandles = fetchCandles, now = Date.now() } = {}) {
  const keep = [];
  for (const w of state.afterClose || []) {
    if (now - w.lookedAt < HOUR) { keep.push(w); continue; }
    try {
      const candles = await _fetchCandles(w.symbol, "15m", 200);
      if (!candles?.length) throw new Error("no candles");
      w.lookedAt = now;
      const end = w.closedAt + WATCH_HOURS * HOUR;
      const verdict = afterExit(w.direction, w.exitPrice, w.atr, candles.filter(c => c.time >= w.closedAt && c.time < end));
      if (!verdict && now < end) { keep.push(w); continue; }
      const all = state.exitReview || (state.exitReview = {});
      const r = all[w.reason] || (all[w.reason] = { early: 0, right: 0, unclear: 0 });
      r[verdict || "unclear"]++;
      console.log(`[AFTER CLOSE] ${w.symbol} ${w.direction}, closed by ${w.reason}: ${verdict === "early" ? "too early, price went on our way" : verdict === "right" ? "right, price turned against it" : "unclear"}`);
    } catch (err) {
      // A delisted coin never answers: give up a day after the watch ends.
      if (now < w.closedAt + (WATCH_HOURS + 24) * HOUR) keep.push(w);
      console.warn(`[AFTER CLOSE] ${w.symbol}: ${err.message}`);
    }
  }
  state.afterClose = keep;
}

/** Lines for the /pnl page. */
export function exitReviewText(state) {
  const rows = Object.entries(state.exitReview || {});
  const waiting = (state.afterClose || []).length;
  if (!rows.length) return `No verdicts yet (${waiting} closed trades being followed)\n`;
  return rows.sort((a, b) => b[1].early + b[1].right - a[1].early - a[1].right)
    .map(([reason, r]) => `${reason}: too early ${r.early}, right ${r.right}, unclear ${r.unclear}\n`).join("") +
    `(luck alone gives about as many "too early" as "right"; ${waiting} still being followed)\n`;
}
