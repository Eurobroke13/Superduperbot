import assert from "node:assert/strict";
import test from "node:test";
import { HOUR, cameBack, cause, diagnose, fetchHistory, fibRetrace, levelsNear, tradesReport, firstMove, indicatorsOf, labelHours, pack, replayShared, sidewaysBasket, simMr, simTrend, to4h, unpack, verdict, weekBootstrap, weeklyStrength } from "../research.js";

const near = (a, b, eps = 1e-6) => assert.ok(Math.abs(a - b) < eps, `${a} !== ${b}`);
const bar = (open, high, low, close) => ({ open, high, low, close });
const long = (o = {}) => ({ signal: "long", setupType: "trend", price: 100, sl: 98, tp: 104, atrVal: 1, ...o });
const FEE = 0.0005, SLIP = 0.0003;

test("full stop: only the first 40% is lost, plus fees and slippage", () => {
  const r = simTrend(long(), [bar(100, 100.2, 97, 97.5)]);
  const e = 100 * (1 + SLIP), x = (e - 2) * (1 - SLIP);
  near(r.net, 100 * 0.4 * (x / e - 1 - 2 * FEE));
  assert.equal(r.reason, "stop");
});

test("a gap through the stop fills at the open, not at the stop", () => {
  const r = simTrend(long(), [bar(100, 100.2, 99.5, 100), bar(90, 91, 89, 90)]);
  near(r.net, 100 * 0.4 * ((90 * (1 - SLIP)) / (100 * (1 + SLIP)) - 1 - 2 * FEE));
});

test("today's rule stops a wobble at entry; more room survives it and wins", () => {
  const bars = [bar(100, 100.8, 99.9, 100.6), bar(100.6, 100.7, 99.5, 100.4), bar(100.4, 105, 100.3, 104.5)];
  const today = simTrend(long(), bars);
  assert.equal(today.reason, "stop");
  assert.equal(today.hours, 0.5);
  const room = simTrend(long(), bars, { beAt: "tp1", earlyTighten: false });
  assert.ok(room.net > 1, `${room.net}`);
});

test("shorts mirror longs", () => {
  const up = [bar(100, 100.8, 99.9, 100.6), bar(100.6, 106, 100.5, 105)];
  const flip = up.map(b => bar(200 - b.open, 200 - b.low, 200 - b.high, 200 - b.close));
  const l = simTrend(long(), up).net;
  const s = simTrend({ signal: "short", setupType: "trend", price: 100, sl: 102, tp: 96, atrVal: 1 }, flip).net;
  assert.ok(l > 0 && Math.abs(l - s) < 0.1, `${l} vs ${s}`);
});

test("mean-reversion: limit needs trade-through; fill bar's good side is ignored", () => {
  const c = long({ setupType: "mean-reversion", sl: 98.8, tp: 101.5, mrRange: { low: 99.7, high: 104.25 } });
  const miss = bar(100, 102, 99.8, 101);
  assert.equal(simMr(c, [miss, miss, miss, miss, bar(100, 100, 99, 100)]), null, "order expires after an hour");
  const r = simMr(c, [bar(100, 102, 99.6, 100), bar(100, 101.6, 100, 101.4), bar(101.4, 104.2, 101, 104)]);
  assert.equal(r.reason, "mr-far-target");
  assert.equal(r.hours, 0.75);
  near(r.net, 100 * (0.65 * (101.5 / 99.7 - 1) + 0.35 * (104 / 99.7 - 1) - 0.0004));
});

test("4h candles only from complete groups, aligned to the clock", () => {
  const c = Array.from({ length: 10 }, (_, i) => ({ time: (i + 2) * HOUR, open: i, high: i + 1, low: i - 1, close: i, volume: 1 }));
  const out = to4h(c);
  assert.deepEqual(out.map(x => x.time / HOUR), [4, 8]);
  assert.deepEqual([out[0].open, out[0].close, out[0].high, out[0].low], [2, 5, 6, 1]);
});

const wk = (n, f) => Array.from({ length: n }, (_, i) => ({ t: i * 20 * HOUR, v: f(i) }));
test("verdict: finds a real edge, and is not fooled by one lucky week", () => {
  const noise = (i) => Math.sin(i * 12.9898) * 1.0;
  const base = wk(400, noise);
  assert.equal(verdict(wk(400, i => noise(i + 7) + 1), base).word, "BETTER");
  assert.equal(verdict(wk(400, i => noise(i + 7) - 1), base).word, "WORSE");
  assert.equal(verdict(wk(400, i => noise(i) + (i < 8 ? 40 : 0)), base).word, "NO PROOF");
  assert.equal(verdict(wk(20, () => 5), base).word, "TOO FEW TRADES");
  const [lo, hi] = weekBootstrap(base, base);
  assert.ok(lo <= 0 && hi >= 0);
});

test("market labels never use the future", () => {
  let p = 100;
  const h = Array.from({ length: 24 * 40 }, (_, i) => { const o = p; p *= 1 + Math.sin(i / 60) * 0.004; return { time: i * HOUR, open: o, high: Math.max(o, p), low: Math.min(o, p), close: p, volume: 1 }; });
  const d = Array.from({ length: 300 }, (_, i) => { const c = 100 + 20 * Math.sin(i / 15); return { time: (i - 260) * 24 * HOUR, open: c, high: c + 1, low: c - 1, close: c, volume: 1 }; });
  const hours = h.slice(300).map(c => c.time + HOUR);
  const cut = hours[200];
  const crash = (cs, ms) => cs.map(c => (c.time + ms > cut ? { ...c, open: 1, high: 1, low: 1, close: 1 } : c));
  const a = labelHours(h, d, hours), b = labelHours(crash(h, HOUR), crash(d, 24 * HOUR), hours);
  for (const T of hours) if (T <= cut) assert.deepEqual(a.get(T), b.get(T));
});

test("history paging keeps closed candles only and stops at `since`", async () => {
  const real = globalThis.fetch;
  const now = Math.floor(Date.now() / HOUR) * HOUR;
  globalThis.fetch = async (u) => {
    const after = Number(new URL(u).searchParams.get("after") || Infinity);
    const data = [];
    for (let t = now; t > now - 700 * HOUR && data.length < 300; t -= HOUR) if (t < after) data.push([t, 1, 1, 1, 1, 1].map(String));
    return { ok: true, json: async () => ({ code: "0", data }) };
  };
  try {
    const c = await fetchHistory("X", "1H", HOUR, now - 500 * HOUR);
    assert.equal(c.length, 500);
    assert.equal(c.at(-1).time, now - HOUR, "the still-open candle is dropped");
    assert.equal(c[0].time, now - 500 * HOUR);
  } finally { globalThis.fetch = real; }
});

test("both bots together: one account, live limits, slots freed when trades end", () => {
  const ev = (sym, h, o = {}) => ({ group: "trend", sym: `${sym}-USDT-SWAP`, t: h * HOUR, signal: "long", score: 6, regime: "bull", live: { net: 1, hours: 5, wait: 0 }, ...o });
  const r = replayShared([
    ev("SOL", 0), ev("AVAX", 0), ev("NEAR", 0),             // third of the same coin group
    ev("SOL", 2), ev("SOL", 6, { live: { net: -3, hours: 1, wait: 0 } }),
    ...["A1", "A2", "A3", "A4", "A5", "A6"].map(s => ev(s, 1)),
    ev("X", 1, { group: "momentum-off" }), ev("Y", 1, { live: null })
  ]);
  // 0.16 of the account each: the fifth long passes 60%, so the sixth is refused.
  assert.deepEqual(r.refused, { "coin group full": 1, "too much on one side": 4, "coin already open": 1 });
  assert.deepEqual(r.taken.map(e => e.t / HOUR), [0, 0, 1, 1, 6]);
  assert.equal(r.sum, 4 - 3);
  assert.equal(r.drop, 3);
});

test("packed candles come back unchanged", () => {
  const c = [{ time: 1798015851490, open: 1.5, high: 2, low: 1, close: 0.00001234, volume: 9e9 }, { time: 2, open: 1, high: 1, low: 1, close: 1, volume: 0 }];
  assert.deepEqual(unpack(pack(c)), c);
});

test("before-costs runs charge nothing", () => {
  near(simTrend(long(), [bar(100, 100.2, 97, 97.5)], { free: true }).net, -0.8);
});

test("entry quality and stopped-too-early, both directions", () => {
  const c = long(), s = { ...c, signal: "short" };
  const up = [bar(100, 100.5, 99.5, 100), bar(100, 101.2, 100, 101)];
  assert.deepEqual([firstMove(c, up), firstMove(s, up)], [1, 0]);
  assert.equal(firstMove(c, [bar(100, 101, 99, 100)]), null);
  const bars = [bar(100, 100, 97, 98), bar(98, 102.5, 98, 102)];
  assert.equal(cameBack(c, bars, { reason: "stop", hours: 0.25 }), 1);
  assert.equal(cameBack(c, bars.slice(0, 1), { reason: "stop", hours: 0.25 }), 0);
  assert.equal(cameBack(c, bars, { reason: "tp3-target", hours: 0.25 }), null);
});

test("names and causes", () => {
  assert.deepEqual(indicatorsOf(["time(+0.2)", "h4-bull", "15m-green-cascade(3)", "h4-bull"]), ["h4-bull", "15m-green-cascade"]);
  const evs = (base, gross, right) => Array.from({ length: 400 }, (_, i) => ({ t: i * 20 * HOUR, base: base + Math.sin(i * 12.9898), gross: gross + Math.sin(i * 12.9898), right: (i * 7) % 100 < right ? 1 : 0 }));
  assert.match(cause(evs(1, 1.5, 50)), /^MAKES/);
  assert.match(cause(evs(-0.5, 0.5, 50)), /^FEES/);
  assert.match(cause(evs(-1, -0.5, 70)), /^EXIT/);
  assert.match(cause(evs(-1, -0.5, 30)), /^ENTRY/);
  assert.match(cause(evs(-1, 0.01, 50)), /^NO EDGE/);
});

test("diagnosis: finds a planted bad indicator, and only on the recent year may it be chosen", () => {
  const cut = 400 * 24 * HOUR;
  const noise = (i) => Math.sin(i * 12.9898);
  const events = Array.from({ length: 4000 }, (_, i) => {
    const poison = i % 4 === 0, lucky = i % 5 === 0;
    const t = i * 4.8 * HOUR;
    const v = noise(i) - (poison ? 2 : 0) - (lucky && t >= cut ? 1.5 : 0) + (lucky && t < cut ? 1.5 : 0);
    return { group: "trend", t, sym: `C${i % 9}-USDT-SWAP`, regime: "bull", signal: "long", setup: "trend", score: 6, tags: ["ok", ...(poison ? ["poison"] : []), ...(lucky ? ["fluke"] : [])],
      base: v, gross: v + 0.1, right: 0.5, back: 0, beTp: v, checked: v, reversed: -v, fixed: { net: v, hours: 2, wait: 0 }, live: { net: v, hours: 2, wait: 0 } };
  });
  const text = diagnose(events, cut).join("\n");
  assert.match(text, /poison \(bull long\).*BAD IN BOTH YEARS/);
  assert.match(text, /fluke \(bull long\).*flipped: luck/);
  assert.match(text, /Fix 1[\s\S]*?→ BETTER/);
});

test("weekly strength: market-neutral, charges costs, uses no future prices to rank", () => {
  const DAY = 24 * HOUR, from = 70 * DAY;
  const mk = (drift) => pack(Array.from({ length: 140 * 96 }, (_, i) => { const p = 100 * Math.exp(drift * i / 96); return { time: i * DAY / 96, open: p, high: p, low: p, close: p, volume: 1 }; }));
  const same = weeklyStrength(new Map(Array.from({ length: 20 }, (_, i) => [`S${i}`, mk(0.01)])), from, 140 * DAY, 7);
  assert.equal(same.length, 10);
  same.forEach(w => near(w.v, -0.16));
  const spread = weeklyStrength(new Map(Array.from({ length: 20 }, (_, i) => [`S${i}`, mk((i - 10) / 1000)])), from, 140 * DAY, 28);
  assert.ok(spread.every(w => w.v > 0));
});

test("sideways basket: only sideways days, neutral, real turnover, follow and fade are opposites", () => {
  const DAY = 24 * HOUR, from = 10 * DAY, to = 16 * DAY;
  const mk = (drift) => pack(Array.from({ length: 20 * 96 }, (_, i) => { const p = 100 * Math.exp(drift * i / 96); return { time: i * DAY / 96, open: p, high: p, low: p, close: p, volume: 1 }; }));
  const coins = (f) => new Map(Array.from({ length: 20 }, (_, i) => [`S${i}`, mk(f(i))]));
  const labels = new Map([10, 11, 12, 13, 14, 15].map(d => [d * DAY, { fixed: d === 12 ? "bull" : "sideways" }]));
  const flat = sidewaysBasket(coins(() => 0.01), labels, from, to, { lookbackDays: 7 });
  assert.deepEqual(flat.map(x => x.t / DAY), [10, 11, 13, 14, 15]);
  // In on day 10, out after day 11, in again on 13, out at the end: $1 each way.
  flat.forEach((x, i) => near(x.v, [-0.08, -0.08, -0.08, 0, -0.08][i]));
  const spread = coins(i => (i - 10) / 100);
  const follow = sidewaysBasket(spread, labels, from, to, { lookbackDays: 7 });
  const fade = sidewaysBasket(spread, labels, from, to, { lookbackDays: 7, fade: true });
  assert.ok(follow.every(x => x.v > 0) && fade.every(x => x.v < 0));
  follow.forEach((x, i) => near(x.v + fade[i].v, 2 * flat[i].v));
});

test("averaging down: two thirds first, the rest once when cheaper, stop unmoved, nothing added on the way up", () => {
  const dip = [bar(100, 100.2, 99.8, 100), bar(100, 100, 99.8, 99.9), bar(99.9, 100, 99.8, 99.9), bar(99.9, 99.9, 98.8, 99), bar(99, 99, 97, 97.5)];
  const r = simTrend(long(), dip, { avgDown: () => true });
  const e = 100 * (1 + SLIP), a = 99 * (1 + SLIP), x = (e - 2) * (1 - SLIP);
  assert.equal(r.averaged, true);
  near(r.net, 100 * (2 / 3 * (x / e - 1 - 2 * FEE) + 1 / 3 * (x / a - 1 - 2 * FEE)), 1e-3);
  assert.equal(simTrend(long(), dip, { avgDown: () => false }).averaged, false);
  assert.equal(simTrend(long(), dip.slice(0, 4), { avgDown: () => true, check: () => true }).averaged, false);
  const up = [bar(100, 101.8, 99.9, 101.7)];
  near(simTrend(long(), up, { avgDown: () => true }).net, 100 * 2 / 3 * ((101.7 * (1 - SLIP)) / e - 1 - 2 * FEE), 1e-3);
});

test("fibonacci: share of the last move given back, only when the move points our way", () => {
  const path = (ps) => ps.map(p => bar(p, p, p, p));
  near(fibRetrace("long", path([100, 110, 105])), 0.5);
  assert.equal(fibRetrace("short", path([100, 110, 105])), null);
  near(fibRetrace("short", path([110, 100, 106])), 0.6);
});

test("levels: support behind a long, resistance in its way, mirrored for a short", () => {
  const ps = [100, 99, 98, 97, 98, 99, 100, 101, 102, 101, 100, 99, 98, 99, 99.5];
  const win = ps.map(p => bar(p, p, p, p));
  const at = (o) => levelsNear({ price: 98.5, atrVal: 1, signal: "long", ...o }, win, []);
  assert.deepEqual(at({}), { back: true, ahead: false });
  assert.deepEqual(at({ signal: "short" }), { back: false, ahead: true });
  assert.deepEqual(at({ price: 101.5 }), { back: false, ahead: true });
});

test("trade report ends with a plain pass or fail", () => {
  const evs = (edge) => Array.from({ length: 900 }, (_, i) => {
    const v = edge + Math.sin(i * 12.9898) * 1.5;
    return { t: Date.parse("2025-01-05") + i * 19 * HOUR, regime: i % 3 ? "bull" : "bear", old: v - 0.1, once: v, now: v, averaged: i % 5 === 0, m15: i % 2 === 0, m30: i % 2 === 1, fib: i % 4 === 0, back: i % 3 === 0, ahead: i % 5 === 0, reason: "stop", after: i % 4 ? "early" : "right" };
  });
  const info = { coins: 1, from: Date.parse("2025-01-05"), to: Date.parse("2026-12-20") };
  const good = tradesReport(evs(1), info);
  assert.equal(good.passed, true);
  assert.match(good.text, /TEST 2: PASSED/);
  assert.match(good.text, /stop .*too early 75%.*→ TOO EARLY/);
  assert.match(tradesReport(evs(0), info).text, /TEST 2: FAILED/);
});
