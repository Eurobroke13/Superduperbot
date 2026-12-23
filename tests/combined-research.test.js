import assert from "node:assert/strict";
import test from "node:test";
import { addNewData, choose, combinedReport, decision, inputsOf, judgeTrades } from "../combined-research.js";

const HOUR = 3600000, T0 = Date.parse("2024-07-05T00:00:00Z");
function lcg(seed) { return () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32); }
/** Proposals every 3 hours. With `edge`, buying pressure in the trade's favour pays, but only with 30m momentum. */
function proposals({ edge = 0, seed = 1, n = 7000 } = {}) {
  const r = lcg(seed);
  return Array.from({ length: n }, (_, i) => {
    const signal = r() < 0.5 ? "long" : "short", flow = r() - 0.5, m30 = r() < 0.5, dir = signal === "long" ? 1 : -1;
    return {
      t: T0 + i * 3 * HOUR, sym: `C${i % 40}`, signal, regime: ["bull", "bear", "sideways"][i % 3], group: "trend", score: 5 + r() * 3,
      rank: r(), breadth: r(), m15: r() < 0.5, m30, fib: r() < 0.3, back: r() < 0.5, ahead: r() < 0.5, held: 1 + r() * 10,
      now: (r() - 0.5) * 4 - 0.1 + edge * (dir * flow * 2 + (m30 ? 0.5 : -0.5)), known: { flow24h: flow, fundingNow: r() - 0.5, oi24h: r() - 0.5 }
    };
  });
}
const all = { known: 1, total: 1 };

test("inputs are seen from the trade's own side; missing ones stay missing", () => {
  const e = { signal: "short", rank: 0.1, breadth: null, score: 6, regime: "bear", group: "trend", m15: true };
  const x = inputsOf(e, { flow24h: -0.2, oi24h: 0.3 });
  assert.equal(x.flow24h, 0.2);
  assert.equal(x.oi24h, 0.3);
  assert.ok(Math.abs(x.strength - 0.4) < 1e-9);
  assert.ok(Number.isNaN(x.agreement) && Number.isNaN(x.fundingNow) && Number.isNaN(x.m30));
});

test("finds a profit that needs both kinds of input, and beats each kind alone", () => {
  const evs = proposals({ edge: 1 }), r = combinedReport(evs, all);
  assert.equal(r.passed, true, r.text);
  const avg = (names) => { const t = choose(evs, names).taken; return t.reduce((s, e) => s + e.now, 0) / t.length; };
  assert.ok(avg(["m30", "flow24h"]) > Math.max(avg(["m30"]), avg(["flow24h"])));
});

test("random trades never pass", () => {
  for (const seed of [2, 3, 4, 5, 6]) assert.equal(combinedReport(proposals({ seed }), all).passed, false);
});

test("never learns from trades that had not closed yet", () => {
  const a = proposals({ edge: 1, seed: 7 }), cut = Date.parse("2025-06-01T00:00:00Z");
  const b = proposals({ edge: 1, seed: 7 }).map(e => (e.t + e.held * HOUR > cut - HOUR ? { ...e, now: -9 * e.now } : e));
  const names = ["m30", "flow24h", "score"], before = (evs) => choose(evs, names).taken.filter(e => e.t < cut + 29 * 24 * HOUR).map(e => e.t);
  assert.ok(before(a).length > 200);
  assert.deepEqual(before(a), before(b));
});

test("respects the live limits: 10 open, 7 a side, one per coin", () => {
  const evs = proposals({ edge: 1, seed: 8 }).map(e => ({ ...e, held: 60, signal: "long" }));
  const t = choose(evs, ["m30"]).taken;
  for (const e of t) {
    const open = t.filter(o => o.t <= e.t && o.t + o.held * HOUR > e.t);
    assert.ok(open.length <= 7 && new Set(open.map(o => o.sym)).size === open.length);
  }
});

test("one good year is not enough", () => {
  const list = Array.from({ length: 800 }, (_, i) => ({ t: Date.parse("2025-01-02") + i * 20 * HOUR, now: i < 400 ? 2 : -0.1, signal: "long", sym: "A", held: 1 }));
  assert.equal(judgeTrades(list).passed, false);
});

test("new data: tries the 1000x name, keeps what it fetched, leaves the unfinished month out", async () => {
  const kept = new Map(), store = { getJson: (k) => kept.get(k) || null, setJson: (k, v) => kept.set(k, v) };
  const asked = [], get = async (u) => { asked.push(u); return null; };
  const evs = [{ sym: "PEPE-USDT-SWAP", t: Date.parse("2025-03-10T00:00:00Z") }, { sym: "PEPE-USDT-SWAP", t: Date.now() }];
  await addNewData(evs, { get, store });
  assert.equal(asked.length, 4);
  assert.ok(asked.some(u => u.includes("1000PEPEUSDT-1m-2025-02")));
  assert.ok(evs[0].known && !evs[1].known);
  await addNewData(evs, { get, store });
  assert.equal(asked.length, 4);
});

test("the decision in plain words", () => {
  assert.match(decision(false, false, false), /STOP: nothing/);
  assert.match(decision(false, false, true), /CONTINUE, with everything together/);
  assert.match(decision(null, false, false), /NOT DECIDED/);
  assert.match(decision(true, false, null), /CONTINUE, with the new data/);
});
