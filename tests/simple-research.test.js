import assert from "node:assert/strict";
import test from "node:test";
import { checkGraduatedExit } from "../bot/exits.js";
import { bestDepth, money, simpleReport } from "../simple-research.js";
import { orderDepths, simTrend } from "../research.js";
const HOUR = 3600000, T0 = Date.parse("2024-07-05T00:00:00Z");
const bar = (open, high, low, close) => ({ open, high, low, close });

test("a deeper limit order waits for a lower price", () => {
  const c = { signal: "long", setupType: "trend", price: 100, sl: 98, tp: 105.5, atrVal: 1 };
  const bars = [bar(100, 100.1, 99.6, 99.8), ...Array(20).fill(bar(99.8, 99.9, 99.7, 99.8))];
  assert.ok(simTrend(c, bars, { avgDown: () => false, limit: 0.25 }));
  assert.equal(simTrend(c, bars, { avgDown: () => false, limit: 0.5 }), null);
});
test("depth is learned only from trades that had already closed; unfilled counts as zero", () => {
  const d = (...xs) => [...xs, null, null].map(x => x === null ? null : { net: x, held: 5 });
  const past = [{ t: T0, deeper: d(1, 5, null) }, { t: T0, deeper: d(1, null, null) }, { t: T0, deeper: d(1, null, null) }];
  const start = T0 + 100 * HOUR;
  assert.equal(bestDepth(past, start), 1);
  assert.equal(bestDepth([...past, { t: start, deeper: d(0, 0, 999) }], start), 1);
  assert.equal(bestDepth(past.slice(1), start), 0);
});
test("totals, worst drop and months", () => {
  const e = (day, now) => ({ t: Date.parse(day), held: 1, now });
  const [a, , b] = money("x", [e("2025-01-05", 2), e("2025-02-05", -3), e("2026-02-05", 1.5)]);
  assert.match(a, /TOTAL \+\$5 from 3 trades \(2025: -\$10, 2026: \+\$15\)/);
  assert.match(b, /worst drop -\$30, 2 of 3 months/);
});
function lcg(seed) { return () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32); }
function proposals(seed, edge) {
  const r = lcg(seed);
  return Array.from({ length: 6000 }, (_, i) => {
    const signal = r() < 0.5 ? "long" : "short", flow = r() - 0.5, score = 5 + r() * 3;
    const now = (r() - 0.5) * 4 - 0.1 + edge * (signal === "long" ? 1 : -1) * flow * 2;
    return { t: T0 + i * 3.4 * HOUR, sym: `C${i % 40}`, signal, regime: ["bull", "bear", "sideways"][i % 3], group: "trend", setup: "trend", tags: ["ema"], score, rank: r(), breadth: r(), held: 5, now,
      deeper: [0.8, 0.6, 0.3, 0.4, 0.4].map(p => r() < p ? { net: now, held: 6 } : null), known: { flow24h: flow } };
  }).map(e => ({ ...e, runners: e.deeper }));
}
test("report: passes with a real edge, not on random trades", async () => {
  assert.match(await simpleReport(proposals(4, 1.5)), /\nPASSED/);
  for (const s of [5, 6]) assert.match(await simpleReport(proposals(s, 0)), /\nNOT PASSED/);
});

test("orders wait just in front of the nearest support and VWAP, mirrored for shorts", () => {
  // A dip to 97 in the past, then a flat stretch at 98.5 and a price of 100. ATR = 2.
  const low = (i) => ({ 60: 97, 59: 98, 61: 98, 58: 99, 62: 99 }[i] ?? (i > 95 ? 98.5 : 104));
  const win = Array.from({ length: 120 }, (_, i) => ({ high: i > 95 ? 98.5 : 110, low: low(i), close: i > 95 ? 98.5 : 105, volume: 1 }));
  const long = { signal: "long", price: 100, atrVal: 2 };
  const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} !== ${b}`);
  const d = orderDepths(long, win, [], 100);
  assert.deepEqual(d.slice(0, 3), [0.25, 0.5, 1]);
  near(d[3], (100 - 97) / 2 - 0.05);
  near(d[4], (100 - 98.5) / 2 - 0.05);
  const flip = win.map(x => ({ high: 200 - x.low, low: 200 - x.high, close: 200 - x.close, volume: 1 }));
  const s = orderDepths({ ...long, signal: "short" }, flip, [], 100);
  near(s[3], d[3]); near(s[4], d[4]);
  // The price is already below both: nothing better to wait for.
  assert.deepEqual(orderDepths({ ...long, price: 96 }, win, [], 96).slice(3), [null, null]);
});

test("runner: no final target, stop 2 ATR behind the best price, never below TP1, mirrored", () => {
  for (const d of [1, -1]) {
    const pos = (runner) => ({ direction: d === 1 ? "long" : "short", entryPrice: 100, atrVal: 1, sl: 100 - d * 2, tp: 100 + d * 4, runner, openedAt: new Date().toISOString() });
    const step = (p, price) => checkGraduatedExit(p, price, price, price, 0.5);
    const p = pos(true);
    assert.equal(step(p, 100 + d * 3.6).partialCloses.length, 2);
    assert.ok(Math.abs(p.sl - (100 + d * 2)) < 1e-9, "TP1 is the floor");
    assert.equal(step(p, 100 + d * 9).exit, false);
    assert.ok(Math.abs(p.sl - (100 + d * 7)) < 1e-9);
    assert.equal(step(p, 100 + d * 8).exit, false);
    assert.equal(step(p, 100 + d * 6.9).reason, "stop-loss");
    assert.equal(step(pos(false), 100 + d * 4.1).reason, "take-profit-full", "the live bot is unchanged");
  }
});
