// =============================================================================
// TEST 3: EVERYTHING TOGETHER. The one closest to a finished bot.
//
// The bot proposes a trade (bull, bear, or a coin trending by itself while the
// market is sideways) and trades it by the live rules. One model then sees ALL we
// know at that moment and says which proposals are worth taking:
//   who is pushing the price, funding, crowded bets   (Binance history)
//   15m and 30m momentum, Fibonacci, support and resistance
//   the bot's own score, the coin's strength against the others, the market label
//
// Fixed before any result was seen. Do not change afterwards to rescue it:
//   - refitted every month on trades that had already CLOSED, never on later ones
//   - takes a proposal when its forecast is in the best third of past forecasts
//   - at most 10 open trades, 7 per side, one per coin, as live
//   - judged from January 2025; passes only with a proven profit after costs and a
//     profit in each year. "Only the chart" and "only the new data" explain, they
//     do not decide.
// =============================================================================
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { FEATURES, addMonth, coinMonth, featuresAt, getFile, monthOf, solve } from "./flow-research.js";
import { HOUR, line, mean, verdict } from "./research.js";

export const JUDGE_FROM = Date.parse("2025-01-01T00:00:00Z");
const MIN_LEARN = 300, SLOTS = 10, PER_SIDE = 7;
const UNSIGNED = new Set(["oi24h", "oi72h", "vol168h"]);   // mean the same for longs and shorts
export const NEW_DATA = FEATURES.filter(f => !/^(ret|vol)/.test(f));
export const CHART = ["m15", "m30", "fib", "back", "ahead", "score", "strength", "agreement", "short", "sideways", "momentum", "ret24h", "ret72h", "ret168h", "vol168h"];
const yes = (x) => (x === null || x === undefined ? NaN : x ? 1 : 0);

/** All inputs of one proposal, seen from its own side: plus = in the trade's favour. */
export function inputsOf(e, known = {}) {
  const dir = e.signal === "long" ? 1 : -1, out = {
    m15: yes(e.m15), m30: yes(e.m30), div1h: yes(e.div1h), div15: yes(e.div15), divergence: e.setup === "rsi-divergence" ? 1 : 0, fib: yes(e.fib), back: yes(e.back), ahead: yes(e.ahead), score: e.score,
    strength: e.rank === null || e.rank === undefined ? NaN : dir * (e.rank - 0.5),
    agreement: e.breadth === null || e.breadth === undefined ? NaN : dir * (e.breadth - 0.5),
    short: dir < 0 ? 1 : 0, sideways: e.regime === "sideways" ? 1 : 0, momentum: e.group === "momentum-off" ? 1 : 0
  };
  for (const f of FEATURES) out[f] = known[f] === undefined ? NaN : (UNSIGNED.has(f) ? 1 : dir) * known[f];
  return out;
}

/** Binance numbers for each proposal, one coin at a time so memory stays small. */
export async function addNewData(events, { get = getFile, store, say = () => {} } = {}) {
  const lastMonth = addMonth(monthOf(Date.now()), -1); // files appear once a month is over
  const bySym = new Map();
  for (const e of events) if (monthOf(e.t) <= lastMonth) (bySym.get(e.sym) || bySym.set(e.sym, []).get(e.sym)).push(e);
  let done = 0, known = 0, total = 0;
  for (const [sym, list] of bySym) {
    const base = sym.split("-")[0], coin = { hours: new Map(), funding: [], metrics: new Map() };
    const months = new Set(list.flatMap(e => [monthOf(e.t), addMonth(monthOf(e.t), -1)]));
    for (const m of [...months].sort()) {
      for (const name of [`${base}USDT`, `1000${base}USDT`]) { // PEPE is 1000PEPE there
        const key = `flow-${name}-${m}`;
        let part = store?.getJson(key);
        if (!part) { part = await coinMonth(get, name, m); store?.setJson(key, part); }
        if (!part.hours.length) continue;
        for (const [h, ...r] of part.hours) coin.hours.set(h, Float64Array.from(r));
        for (const [h, ...r] of part.metrics) { const old = coin.metrics.get(h); if (!old || old[3] <= r[3]) coin.metrics.set(h, r.map(v => v ?? NaN)); }
        coin.funding.push(...part.funding);
        break;
      }
    }
    coin.funding.sort((a, b) => a.t - b.t);
    for (const e of list) {
      e.known = featuresAt(coin, e.t);
      total++;
      if (Number.isFinite(e.known.flow24h)) known++;
    }
    if (++done % 10 === 0 || done === bySym.size) say(`New data added for ${done}/${bySym.size} coins`);
    await new Promise(r => setImmediate(r));
  }
  return { known, total };
}

/** Which proposals does the model take? Learns only from trades closed before the month. */
export function choose(events, names, judgeFrom = JUDGE_FROM, prune = null, atLeast = MIN_LEARN) {
  const all = [...events].sort((a, b) => a.t - b.t).map(e => ({ e, end: e.t + e.held * HOUR, x: inputsOf(e, e.known) }));
  const taken = [], offered = [], fits = [], refused = new Set();
  let month = null, model = null;
  for (const p of all) {
    if (p.e.t < judgeFrom) continue;
    if (monthOf(p.e.t) !== month) {
      month = monthOf(p.e.t);
      const start = Date.parse(`${month}-01T00:00:00Z`);
      const past = all.filter(q => q.end + HOUR <= start);
      const rule = prune ? prune(past.map(q => q.e)) : { keep: () => true, dropped: [] };
      model = fit(past.filter(q => rule.keep(q.e)), names, atLeast);
      if (model) { model.keep = rule.keep; fits.push({ month, w: model.w, dropped: rule.dropped }); }
    }
    if (!model) continue;
    offered.push(p.e);
    if (!model.keep(p.e)) refused.add(p.e);
    if (model.keep(p.e) && model.score(p.x) >= model.bar) taken.push(p.e);
  }
  return { taken: withLimits(taken), offered, fits, names, keptAt: (e) => !refused.has(e) };
}
function fit(past, names, atLeast = MIN_LEARN) {
  if (past.length < atLeast) return null;
  const stat = names.map(k => {
    const v = past.map(p => p.x[k]).filter(Number.isFinite), m = mean(v);
    return [m, Math.sqrt(mean(v.map(x => (x - m) ** 2))) || 1];
  });
  const row = (x) => names.map((k, i) => (Number.isFinite(x[k]) ? Math.max(-3, Math.min(3, (x[k] - stat[i][0]) / stat[i][1])) : 0));
  const X = past.map(p => row(p.x)), y = past.map(p => Math.max(-6, Math.min(6, p.e.now))), avg = mean(y);
  const A = names.map((_, i) => names.map((_, j) => X.reduce((s, r) => s + r[i] * r[j], 0) + (i === j ? past.length * 0.05 : 0)));
  const w = solve(A, names.map((_, i) => X.reduce((s, r, n) => s + r[i] * (y[n] - avg), 0)));
  const score = (x) => row(x).reduce((s, v, i) => s + v * w[i], 0);
  const seen = past.map(p => score(p.x)).sort((a, b) => a - b);
  return { w, score, bar: seen[Math.floor(seen.length * 2 / 3)] };
}
function withLimits(list) {
  let open = [];
  return list.filter(e => {
    open = open.filter(o => o.until > e.t);
    if (open.length >= SLOTS || open.some(o => o.sym === e.sym) || open.filter(o => o.signal === e.signal).length >= PER_SIDE) return false;
    open.push({ sym: e.sym, signal: e.signal, until: e.t + e.held * HOUR });
    return true;
  });
}

const usd = (p) => `${p < 0 ? "-" : "+"}$${Math.abs(p * 10).toFixed(2)}`;
export function judgeTrades(list) {
  const xs = list.map(e => ({ t: e.t, v: e.now })), r = verdict(xs, xs.map(x => ({ t: x.t, v: 0 })));
  const years = [...new Set(list.map(e => new Date(e.t).getUTCFullYear()))].sort().map(y => [y, list.filter(e => new Date(e.t).getUTCFullYear() === y)]);
  const passed = r.word === "BETTER" && years.length >= 2 && years.every(([, v]) => mean(v.map(e => e.now)) > 0);
  return { ...r, xs, years, passed };
}
export function lines(name, list) {
  if (!list.length) return [`  ${name}: no trades`];
  const r = judgeTrades(list);
  return [line(name, r.xs),
    `    ${r.years.map(([y, v]) => `${y}: ${usd(mean(v.map(e => e.now)))} (${v.length})`).join(", ")}`,
    `    → ${r.passed ? "MAKES MONEY" : r.word === "WORSE" ? "LOSES MONEY" : r.word === "BETTER" ? "NO PROOF (not in every year)" : r.word} (likely range ${usd(r.lo)} to ${usd(r.hi)}; first half ${usd(r.first)}, second half ${usd(r.second)})`];
}

export function combinedReport(events, coverage, judgeFrom = JUDGE_FROM) {
  const usable = events.filter(e => e.known), main = choose(usable, [...new Set([...CHART, ...NEW_DATA])], judgeFrom);
  const L = ["=== TEST 3: EVERYTHING TOGETHER ===",
    "The bot proposes trades; one model that sees all inputs takes the best third. Averages per $1,000 of planned position, after costs.",
    `New data found for ${(100 * coverage.known / Math.max(1, coverage.total)).toFixed(0)}% of ${coverage.total} proposals; ${main.offered.length} proposals judged.`,
    "", "THE ONE THAT DECIDES", ...lines("everything together", main.taken),
    "", "TO UNDERSTAND IT (these do not decide)", ...lines("every proposal, no model", main.offered)];
  for (const r of ["bull", "bear", "sideways"]) L.push(...lines(`everything together, ${r}`, main.taken.filter(e => e.regime === r)));
  L.push(...lines("model with only the chart", choose(usable, CHART, judgeFrom).taken));
  L.push(...lines("model with only the new data", choose(usable, NEW_DATA, judgeFrom).taken));
  L.push("", "What the model learned (last month; plus = better trades when this is in the trade's favour)");
  const w = main.fits.at(-1)?.w || [];
  for (const [k, v] of main.names.map((k, i) => [k, w[i] ?? 0]).sort((a, b) => Math.abs(b[1]) - Math.abs(a[1])).slice(0, 15)) L.push(`  ${k.padEnd(18)} ${v >= 0 ? "+" : ""}${v.toFixed(3)}`);
  const passed = judgeTrades(main.taken).passed;
  L.push("", passed ? "FINAL ANSWER, TEST 3: PASSED. All inputs together made money after costs in every year, with proof."
    : "FINAL ANSWER, TEST 3: FAILED. Even with everything together there is no proven profit after costs.");
  return { text: L.join("\n"), passed };
}

// ── One decision ─────────────────────────────────────────────────────────────
const NOTE = path.join(os.tmpdir(), "superduperbot-test1.json");
export const noteTest1 = (passed) => { try { fs.writeFileSync(NOTE, JSON.stringify({ passed, at: Date.now() })); } catch { /* shown as not run */ } };
export function readTest1() {
  try { const x = JSON.parse(fs.readFileSync(NOTE)); return Date.now() - x.at < 24 * HOUR ? x.passed : null; } catch { return null; }
}
export function decision(one, two, three) {
  const word = (x) => (x === null ? "DID NOT RUN" : x ? "PASSED" : "FAILED");
  const L = ["", "=== THE DECISION ===",
    `  3. everything together        ${word(three)}`,
    `  1. new data on its own        ${word(one)}`,
    `  2. today's bot, new rules     ${word(two)}`, ""];
  if (three || one || two) L.push(`CONTINUE, with ${three ? "everything together" : one ? "the new data strategy" : "today's bot"} only, on paper money first.`);
  else if (one === null || three === null) L.push("NOT DECIDED: a test did not run. Read the error above and run it again.");
  else L.push("STOP: nothing made a proven profit in 2025 and 2026 after costs.");
  return L.join("\n");
}
