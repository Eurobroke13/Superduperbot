import assert from "node:assert/strict";
import test from "node:test";

process.env.DATABASE_URL = process.env.DATABASE_URL || "postgres://test:test@127.0.0.1:1/test";
const { assessPosition, positionCheckSummary, watchPosition } = await import("../bot/position-check.js");
const { closePosition, executePartialClose } = await import("../bot/exits.js");
const { notifyTrade } = await import("../bot/telegram.js");
const { simMr, simTrend } = await import("../research.js");

const HOUR = 3600000;
const NOW = Date.UTC(2026, 11, 23, 12, 7);
const LAST = Date.UTC(2026, 11, 23, 11); // open time of the last closed hour
const series = (f, n = 151, end = LAST) => Array.from({ length: n }, (_, i) => {
  const c = f(i, n);
  return { time: end - (n - 1 - i) * HOUR, open: c, high: c + 0.3, low: c - 0.3, close: c, volume: 100 };
});
// Falls ever faster at the end, so momentum agrees with the trend.
const falling = series((i) => 200 - Math.max(0, i - 80) ** 1.5 / 20);
const rising = series((i) => 100 + Math.max(0, i - 80) ** 1.5 / 20);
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
  assert.equal(assessPosition("long", "trend", bounce).invalid, false, "one bad hour alone is not enough");
  assert.equal(assessPosition("long", "trend", falling.slice(0, 20)).invalid, false, "no data never flags");
});

test("sideways trades: two closed hours beyond the range, losing side only", () => {
  const mr = "mean-reversion";
  assert.equal(assessPosition("long", mr, range([95, 94])).invalid, true);
  assert.equal(assessPosition("long", mr, range([95, 98])).invalid, false);
  assert.equal(assessPosition("short", mr, range([95, 94])).invalid, false);
  assert.equal(assessPosition("short", mr, range([105, 106])).invalid, true);
});

test("both services together check each closed hour once and flag once", async () => {
  let calls = 0;
  const pos = position();
  const at = (candles, now) => watchPosition(pos, 95, { now, _fetchCandles: async () => { calls++; return candles; } });
  const calm = series(() => 100);
  assert.equal(await at(calm, NOW), false);                 // runner
  assert.equal(await at(calm, NOW + 5 * 60000), false);     // runner again
  assert.equal(await at(calm, NOW + 8 * 60000), false);     // main bot
  assert.equal(calls, 1, "same hour, one lookup");
  const next = falling.map(c => ({ ...c, time: c.time + HOUR }));
  assert.equal(await at(falling, NOW + HOUR), false, "candle not out yet: try again");
  assert.equal(await at(next, NOW + HOUR + 60000), true, "then whichever runs next flags it");
  assert.equal(await at(next, NOW + 2 * HOUR), false, "never twice");
  assert.equal(calls, 3);
});

test("ignores the candle still forming and hours from before the entry", async () => {
  const forming = [...series(() => 100), { ...falling.at(-1), time: LAST + HOUR, close: 1, low: 1 }];
  assert.equal(await watchPosition(position(), 95, { now: NOW, _fetchCandles: async () => forming }), false);
  const young = position({ openedAt: new Date(NOW - 1.5 * HOUR).toISOString() });
  assert.equal(await watchPosition(young, 95, { now: NOW, _fetchCandles: async () => { throw new Error("must not ask"); } }), false);
});

test("nothing is closed; the score compares the check with the real ending", async () => {
  const pos = position();
  const state = { cash: 1000, positions: { [pos.symbol]: pos }, trades: [], lastRegime: { label: "bull" } };
  const before = structuredClone(pos);
  await watchPosition(pos, 95, { now: NOW, _fetchCandles: async () => falling });
  const { watch, ...rest } = pos;
  assert.deepEqual(rest, before, "position untouched apart from the note");
  assert.equal(state.cash, 1000);
  // (95-100)*10 − entry fee 0.5 − exit fee 95*10*0.0005
  assert.ok(Math.abs(watch.ifClosed - (-50 - 0.5 - 0.475)) < 1e-9);

  const a = executePartialClose(pos.symbol, 104, 0.3, "tp1", pos, state);
  assert.equal(a.positionCheck, undefined);
  const b = closePosition(pos.symbol, 98, "stop-loss", pos, state, null);
  assert.ok(Math.abs(b.positionCheck.actual - (a.pnl + b.pnl)) < 1e-3);
  assert.ok(b.positionCheck.better < 0, "holding on was better here");
  assert.deepEqual([state.positionCheck.count, state.positionCheck.better], [1, 0]);
  assert.match(positionCheckSummary(state), /1 finished, earlier close better in 0/);
  assert.match(positionCheckSummary({}), /no finished cases/);
});

test("Telegram messages for a flag and for the final score", async () => {
  const sent = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (_, o) => { sent.push(JSON.parse(o.body).text); return { ok: true }; };
  try {
    const env = { TELEGRAM_BOT_TOKEN: "x", TELEGRAM_CHAT_ID: "y" };
    await notifyTrade("WATCH", { ...position(), watch: { reason: "indicators-against", ifClosed: -5 } }, {}, env);
    await notifyTrade("CLOSE", { ...position(), exitPrice: 98, pnl: -9, exitReason: "stop-loss", positionCheck: { ifClosed: -5, actual: -9 } }, {}, env);
  } finally { globalThis.fetch = real; }
  assert.match(sent[0], /the trade stays open/);
  assert.match(sent[1], /\$-5\.00 instead of \$-9\.00/);
});

test("research uses the check only on full hours, and not in the first hour", () => {
  const bars = Array.from({ length: 40 }, (_, i) => ({ time: LAST + i * HOUR / 4, open: 100, high: 100.1, low: 99.9, close: 100, atr: 1 }));
  const asked = [];
  const check = (T) => { asked.push(T); return T >= LAST + 3 * HOUR; };
  const c = { signal: "long", setupType: "trend", price: 100, sl: 98, tp: 104, atrVal: 1 };
  const r = simTrend(c, bars, { check });
  assert.deepEqual([r.reason, r.hours], ["position-check", 3]);
  assert.deepEqual(asked, [LAST + 2 * HOUR, LAST + 3 * HOUR]);
  const m = simMr({ ...c, setupType: "mean-reversion", tp: 102, sl: 98.8, mrRange: { low: 99, high: 104 } }, bars, { limit: false, check });
  assert.deepEqual([m.reason, m.hours], ["position-check", 3]);
});
