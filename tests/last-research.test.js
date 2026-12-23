import assert from "node:assert/strict";
import test from "node:test";
import { asLimit, findDamage, lastReport, all15m } from "../last-research.js";
import { REMOVED_SIGNALS, SIGNAL_WEIGHTS } from "../bot/config.js";
import { brokeSwing, entryOn15, rsiDivergence, simTrend } from "../research.js";

const HOUR = 3600000, near = (a, b, eps = 1e-6) => assert.ok(Math.abs(a - b) < eps, `${a} !== ${b}`);
const bar = (open, high, low, close) => ({ open, high, low, close });
/** Straight lines between the given [candle, price] corners. */
function path(corners) {
  const out = [];
  for (let k = 1; k < corners.length; k++) {
    const [a, p] = corners[k - 1], [b, q] = corners[k];
    for (let i = a; i < b; i++) { const c = p + (q - p) * (i - a) / (b - a); out.push({ time: i * HOUR, open: c, high: c + 0.1, low: c - 0.1, close: c }); }
  }
  return out;
}
const flip = (w) => w.map(c => ({ ...c, open: 200 - c.open, high: 200 - c.low, low: 200 - c.high, close: 200 - c.close }));
// Steep fall, bounce, then a slow drift to a slightly lower low: price lower, RSI higher.
const diverging = path([[0, 110], [30, 111], [50, 110], [60, 95], [70, 101], [90, 94.5], [95, 97]]);
// The second fall is as steep as the first and much deeper: no divergence.
const falling = path([[0, 110], [30, 111], [50, 110], [60, 100], [66, 101], [80, 80], [85, 82]]);

test("RSI divergence: found at the same two lows, mirrored for highs, absent in a real fall", () => {
  const d = rsiDivergence("long", diverging);
  assert.ok(d, "expected a divergence");
  near(d.level, 94.4, 0.01);
  near(rsiDivergence("short", flip(diverging)).level, 105.6, 0.01);
  assert.equal(rsiDivergence("short", diverging), null);
  assert.equal(rsiDivergence("long", falling), null);
});

test("a divergence is not known before its second low is confirmed", () => {
  assert.equal(rsiDivergence("long", diverging.slice(0, 92)), null);
  assert.ok(rsiDivergence("long", diverging.slice(0, 93)));
});

test("15m timing: true only after the close passes the last small high", () => {
  const w = path([[0, 100], [20, 95], [24, 97], [28, 94], [34, 96.5]]);
  assert.equal(brokeSwing("long", w), false);
  const up = [...w, ...path([[0, 96.6], [3, 98]])];
  assert.equal(brokeSwing("long", up), true);
  assert.equal(brokeSwing("short", flip(up)), true);
});

const long = (o = {}) => ({ signal: "long", setupType: "trend", price: 100, sl: 98, tp: 105.5, atrVal: 1, ...o });
const calm = bar(100, 100.1, 99.9, 100), one = { avgDown: () => false, limit: true };
test("limit order: needs price to go through it, expires after 4 hours, pays the maker fee", () => {
  assert.equal(simTrend(long(), Array(20).fill(calm), one), null);
  assert.equal(simTrend(long(), [...Array(16).fill(calm), bar(100, 100, 98, 99)], one), null);
  assert.equal(simTrend(long(), [bar(100, 100, 99.75, 100), ...Array(16).fill(calm)], one), null, "touching is not enough");
  const r = simTrend(long(), [calm, bar(100, 100, 99.7, 99.9), bar(99.9, 99.9, 97, 97.2)], one);
  assert.equal(r.wait, 0.25);
  near(r.net, 100 * 2 / 3 * (97.75 * (1 - 0.0003) / 99.75 - 1 - 0.0002 - 0.0005), 1e-4);
});
test("limit order: a target reached inside the fill candle does not count", () => {
  const r = simTrend(long(), [bar(100, 104, 99.5, 99.8), calm, calm], one);
  assert.equal(r.reason, "max-age");
});
test("divergence stop stays at its level however good the fill was", () => {
  const c = long({ setupType: "rsi-divergence", stopIsLevel: true, sl: 99 });
  const r = simTrend(c, [bar(100, 100, 99.6, 99.7), bar(99.7, 99.7, 98.9, 99)], one);
  assert.equal(r.reason, "stop");
  near(r.exit, 99);
});

function lcg(seed) { return () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32); }
/** `bad` = a tag that costs money. `edge` = buying pressure pays. */
function proposals({ seed = 1, bad = 0, edge = 0, n = 6000 } = {}) {
  const r = lcg(seed);
  return Array.from({ length: n }, (_, i) => {
    const signal = r() < 0.5 ? "long" : "short", flow = r() - 0.5, dir = signal === "long" ? 1 : -1, div = r() < 0.2, tag = r() < 0.4;
    const now = (r() - 0.5) * 4 - 0.1 + edge * dir * flow * 2 - (tag ? bad : 0);
    return { t: Date.parse("2024-07-05T00:00:00Z") + i * 3.4 * HOUR, sym: `C${i % 40}`, signal, regime: ["bull", "bear", "sideways"][i % 3], group: div ? "div-both" : "trend",
      setup: div ? "rsi-divergence" : "trend", tags: [div ? "rsi-divergence" : "ema", ...(tag ? ["poison"] : [])], score: 5, rank: r(), breadth: r(), held: 5, now,
      limit: r() < 0.7 ? { net: now + 0.05, held: 6 } : null, timed: i % 3 ? { net: now, held: 6 } : null, m15: r() < 0.5, m30: r() < 0.5, fib: false, back: r() < 0.5, ahead: r() < 0.5, div1h: div, div15: false, known: { flow24h: flow } };
  });
}
const all = { known: 1, total: 1 };

test("damage: throws out a proven loser, keeps harmless things, and says so", () => {
  const evs = asLimit(proposals({ bad: 2 })), d = findDamage(evs);
  assert.ok(d.dropped.some(x => x.includes("poison")), d.dropped.join());
  assert.equal(d.keep(evs.find(e => e.tags.includes("poison"))), false);
  assert.ok(d.dropped.every(x => !x.includes("indicator: ema")));
  assert.ok(findDamage(asLimit(proposals({ seed: 3 }))).dropped.length <= 2);
});
test("full report: passes with a real edge, fails on random trades", async () => {
  assert.match(await lastReport(proposals({ edge: 1.5, bad: 1, seed: 4 }), all), /CONTINUE: the bot with/);
  for (const seed of [5, 6, 7]) assert.match(await lastReport(proposals({ seed }), all), /STOP: neither bot/);
});

test("the 15m bot keeps every market, and drops only plays that never turned on 15m", () => {
  const e = (regime, setup, timed) => ({ regime, setup, now: 1, held: 5, timed });
  const out = all15m([e("bull", "trend", { net: 2, held: 3 }), e("bear", "trend", { net: 3, held: 3 }), e("sideways", "trend", { net: 4, held: 3 }), e("bull", "trend", null), e("bear", "rsi-divergence")]);
  assert.deepEqual(out.map(x => [x.regime, x.now]), [["bull", 2], ["bear", 3], ["sideways", 4], ["bear", 1]]);
});

test("15m entry: waits for a dip and the turn, stop under the dip, mirrored for shorts", () => {
  const c = { signal: "long", setupType: "trend", price: 100, atrVal: 4, sl: 92, tp: 122 };
  const before = path([[0, 97], [40, 100]]), after = path([[0, 100], [3, 97.5], [5, 98.3], [8, 96], [14, 100]]);
  const e = entryOn15(c, before, after);
  assert.ok(e && e.at > 8, "enters only after the turn");
  assert.ok(e.cand.price < 100);
  near(e.cand.sl, 95.9 - 0.4, 0.01);
  const s = entryOn15({ ...c, signal: "short", sl: 108, tp: 78 }, flip(before), flip(after));
  assert.equal(s.at, e.at);
  near(s.cand.sl, 200 - e.cand.sl, 1e-6);
  assert.equal(entryOn15(c, before, path([[0, 100], [20, 110]])), null, "no dip, no trade");
  assert.equal(entryOn15(c, before, path([[0, 100], [10, 90], [20, 100]])), null, "stop level broken first");
});
test("every signal with weight 0 is really removed from the scoring", () => {
  for (const [k, w] of Object.entries(SIGNAL_WEIGHTS)) if (w === 0) assert.ok(REMOVED_SIGNALS.has(k), k);
  assert.ok(REMOVED_SIGNALS.has("ribbon-h4-align-bull"));
});
