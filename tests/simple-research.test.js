import assert from "node:assert/strict";
import test from "node:test";
import { bestDepth, money, simpleReport } from "../simple-research.js";
import { simTrend } from "../research.js";
const HOUR = 3600000, T0 = Date.parse("2024-07-05T00:00:00Z");
const bar = (open, high, low, close) => ({ open, high, low, close });

test("a deeper limit order waits for a lower price", () => {
  const c = { signal: "long", setupType: "trend", price: 100, sl: 98, tp: 105.5, atrVal: 1 };
  const bars = [bar(100, 100.1, 99.6, 99.8), ...Array(20).fill(bar(99.8, 99.9, 99.7, 99.8))];
  assert.ok(simTrend(c, bars, { avgDown: () => false, limit: 0.25 }));
  assert.equal(simTrend(c, bars, { avgDown: () => false, limit: 0.5 }), null);
});
test("depth is learned only from trades that had already closed; unfilled counts as zero", () => {
  const d = (a, b, c) => [a, b, c].map(x => x === null ? null : { net: x, held: 5 });
  const past = [{ t: T0, deeper: d(1, 5, null) }, { t: T0, deeper: d(1, null, null) }, { t: T0, deeper: d(1, null, null) }];
  const start = T0 + 100 * HOUR;
  assert.equal(bestDepth(past, start), 1);
  assert.equal(bestDepth([...past, { t: start, deeper: d(0, 0, 999) }], start), 1);
  assert.equal(bestDepth(past.slice(1), start), 0);
});
test("totals, worst drop and months", () => {
  const e = (day, now) => ({ t: Date.parse(day), held: 1, now });
  const [a, b] = money("x", [e("2025-01-05", 2), e("2025-02-05", -3), e("2026-02-05", 1.5)]);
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
      deeper: [0.8, 0.6, 0.3].map(p => r() < p ? { net: now, held: 6 } : null), known: { flow24h: flow } };
  });
}
test("report: passes with a real edge, not on random trades", async () => {
  assert.match(await simpleReport(proposals(4, 1.5)), /\nPASSED/);
  for (const s of [5, 6]) assert.match(await simpleReport(proposals(s, 0)), /\nNOT PASSED/);
});
