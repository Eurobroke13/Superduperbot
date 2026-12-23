import assert from "node:assert/strict";
import test from "node:test";

process.env.DATABASE_URL = process.env.DATABASE_URL || "postgres://test:test@127.0.0.1:1/test";
const { assessPosition, checkPosition } = await import("../bot/position-check.js");
const { registerExit } = await import("../bot/cooldown.js");
const { simMr, simTrend } = await import("../research.js");

const HOUR = 3600000, BAR = HOUR / 4;
const NOW = Date.UTC(2026, 11, 23, 12, 7);
const LAST = Date.UTC(2026, 11, 23, 11, 45); // open time of the last closed 15m candle
const series = (f, n = 300, end = LAST) => Array.from({ length: n }, (_, i) => {
  const c = f(i, n);
  return { time: end - (n - 1 - i) * BAR, open: c, high: c + 0.3, low: c - 0.3, close: c, volume: 100 };
});
// Falls ever faster at the end, so momentum agrees with the trend.
const falling = series((i) => 200 - Math.max(0, i - 220) ** 1.5 / 20);
const rising = series((i) => 100 + Math.max(0, i - 220) ** 1.5 / 20);
const range = (tail) => series((i, n) => (i >= n - tail.length ? tail[i - (n - tail.length)] : 100 + 3 * Math.sin(i / 3)));
const position = (o = {}) => ({
  symbol: "AAA-USDT-SWAP", direction: "long", setupType: "trend", entryPrice: 100, size: 10, notional: 200,
  leverage: 5, entryFees: 0.5, openedAt: new Date(NOW - 10 * HOUR).toISOString(), ...o
});

test("trend trades: invalid when momentum and value are both against, mirrored for shorts", () => {
  assert.equal(assessPosition("long", "trend", falling).invalid, true);
  assert.equal(assessPosition("short", "trend", falling).invalid, false);
  assert.equal(assessPosition("short", "breakout", rising).invalid, true);
  assert.equal(assessPosition("long", "breakout", rising).invalid, false);
  const bounce = [...falling.slice(0, -1), { ...falling.at(-1), close: 200, high: 200 }];
  assert.equal(assessPosition("long", "trend", bounce).invalid, false, "one bad candle alone is not enough");
  assert.equal(assessPosition("long", "trend", falling.slice(0, 20)).invalid, false, "no data never flags");
});

test("sideways trades: two closed candles beyond the range, losing side only", () => {
  const mr = "mean-reversion";
  assert.equal(assessPosition("long", mr, range([95, 94])).invalid, true);
  assert.equal(assessPosition("long", mr, range([95, 98])).invalid, false);
  assert.equal(assessPosition("short", mr, range([95, 94])).invalid, false);
  assert.equal(assessPosition("short", mr, range([105, 106])).invalid, true);
});

test("both services together check each closed candle once", async () => {
  let calls = 0;
  const pos = position();
  const at = (candles, now) => checkPosition(pos, { now, _fetchCandles: async () => { calls++; return candles; } });
  const calm = series(() => 100);
  assert.equal(await at(calm, NOW), null);                 // runner
  assert.equal(await at(calm, NOW + 5 * 60000), null);     // runner again
  assert.equal(await at(calm, NOW + 7 * 60000), null);     // main bot
  assert.equal(calls, 1, "same candle, one lookup");
  const next = falling.map(c => ({ ...c, time: c.time + BAR }));
  assert.equal(await at(falling, NOW + BAR), null, "candle not out yet: try again");
  assert.equal(await at(next, NOW + BAR + 60000), "indicators-against", "whichever runs next acts");
  assert.equal(calls, 3);
});

test("ignores the open candle, candles from before the entry, and trades past their first target", async () => {
  const forming = [...series(() => 100), { ...falling.at(-1), time: LAST + BAR, close: 1, low: 1 }];
  const check = (pos, candles) => checkPosition(pos, { now: NOW, _fetchCandles: async () => candles ?? assert.fail("must not ask") });
  assert.equal(await check(position(), forming), null);
  assert.equal(await check(position({ openedAt: new Date(NOW - 0.4 * HOUR).toISOString() })), null);
  assert.equal(await check(position({ tpLevels: { tp1: { hit: true } } })), null);
  assert.equal(await check(position({ mrPlan: { meanHit: true } })), null);
  process.env.POSITION_CHECK = "false";
  try { assert.equal(await check(position()), null); } finally { delete process.env.POSITION_CHECK; }
});

test("a coin closed by the check rests for at least 4 hours", () => {
  for (const reason of ["indicators-against", "range-broken"]) {
    const cooldowns = {};
    registerExit(cooldowns, { symbol: "A", reason, closedAt: new Date(NOW).toISOString() });
    assert.ok(new Date(cooldowns.A.expiresAt) - NOW >= 4 * HOUR);
  }
});

test("research asks on every 15m candle once two of them are inside the trade", () => {
  const bars = Array.from({ length: 40 }, (_, i) => ({ time: LAST + i * HOUR / 4, open: 100, high: 100.1, low: 99.9, close: 100, atr: 1 }));
  const asked = [];
  const check = (T) => { asked.push(T); return T >= LAST + 3 * BAR; };
  const c = { signal: "long", setupType: "trend", price: 100, sl: 98, tp: 104, atrVal: 1 };
  const r = simTrend(c, bars, { check });
  assert.deepEqual([r.reason, r.hours], ["position-check", 1]);
  assert.deepEqual(asked, [LAST + BAR, LAST + 2 * BAR, LAST + 3 * BAR]);
  const m = simMr({ ...c, setupType: "mean-reversion", tp: 102, sl: 98.8, mrRange: { low: 99, high: 104 } }, bars, { limit: false, check });
  assert.deepEqual([m.reason, m.hours], ["position-check", 1]);
});
