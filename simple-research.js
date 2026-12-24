// =============================================================================
// LIMIT ORDERS ONLY (the user's version, 24 Dec 2026): the learning bot without RSI
// divergence trades and without scores of 7+, every entry a waiting limit order.
// Where the order waits is learned: three fixed discounts, the nearest support (or
// resistance for shorts), or the 24h VWAP. Each month the bot uses the one that earned
// most per proposal on trades already closed. No fill, or no such level, earns 0.
//
// This version was chosen AFTER seeing the last test on the same two years, so a
// good result here is weaker evidence than the numbers suggest.
// =============================================================================
import { CHART, JUDGE_FROM, NEW_DATA, choose, judgeTrades, lines, withLimits } from "./combined-research.js";
import { monthOf } from "./flow-research.js";
import { ORDERS, HOUR } from "./research.js";
import { findDamage } from "./last-research.js";

export const MAX_SCORE = 7;
const breathe = () => new Promise(r => setImmediate(r));
const dollars = (x) => `${x < 0 ? "-" : "+"}$${Math.abs(x).toFixed(0)}`;
const sum = (list) => list.reduce((s, e) => s + e.now * 10, 0); // now = % of a $1,000 trade

export const atDepth = (events, k) => events.filter(e => e.deeper?.[k]).map(e => ({ ...e, now: e.deeper[k].net, held: e.deeper[k].held }));

/** The depth that earned most per proposal, looking only at what had closed before `start`. */
export function bestDepth(events, start) {
  const value = ORDERS.map((_, k) => {
    let total = 0, n = 0;
    for (const e of events) {
      const d = e.deeper?.[k];
      if (e.t + ((d ? d.held : 4) + 1) * HOUR > start) continue;
      n++; total += d ? d.net : 0;
    }
    return n ? total / n : -Infinity;
  });
  return value.indexOf(Math.max(...value));
}

/** Money, not averages: $1,000 in every trade, booked on the day it closes. */
export function money(name, list) {
  if (!list.length) return [`  ${name}: no trades`];
  let total = 0, peak = 0, drop = 0;
  const months = new Map(), years = new Map();
  for (const e of [...list].sort((a, b) => a.t + a.held * HOUR - b.t - b.held * HOUR)) {
    const usd = e.now * 10, m = monthOf(e.t), y = m.slice(0, 4);
    total += usd; peak = Math.max(peak, total); drop = Math.max(drop, peak - total);
    months.set(m, (months.get(m) || 0) + usd); years.set(y, (years.get(y) || 0) + usd);
  }
  const won = [...months.values()].filter(x => x > 0).length;
  return [`  ${name}: TOTAL ${dollars(total)} from ${list.length} trades (${[...years].sort().map(([y, v]) => `${y}: ${dollars(v)}`).join(", ")})`,
    `    worst drop ${dollars(-drop)}, ${won} of ${months.size} months with a profit`];
}

export async function simpleReport(events, judgeFrom = JUDGE_FROM) {
  const names = [...new Set([...CHART, ...NEW_DATA])];
  const all = events.filter(e => e.known && e.deeper), mine = all.filter(e => e.score < MAX_SCORE);
  const byDepth = [];
  for (let k = 0; k < ORDERS.length; k++) { byDepth.push(choose(atDepth(mine, k), names, judgeFrom, findDamage)); await breathe(); }
  const used = new Map();
  for (const m of new Set(mine.filter(e => e.t >= judgeFrom).map(e => monthOf(e.t)))) used.set(m, bestDepth(mine, Date.parse(`${m}-01T00:00:00Z`)));
  const bot = withLimits(byDepth.flatMap((r, k) => r.taken.filter(e => used.get(monthOf(e.t)) === k)).sort((a, b) => a.t - b.t));
  const show = (name, list) => (list.length ? [...money(name, list), ...lines(name, list)] : lines(name, list));
  const L = ["=== LIMIT ORDERS ONLY ===",
    "The learning bot, bull, bear and sideways. No RSI divergence trades, no scores of 7+, every entry a limit order.",
    "Totals with $1,000 in every trade and at most 10 open at once, after fees and slippage. Funding fees are not included.",
    "", "THE ONE THAT DECIDES", ...show("the bot", bot),
    "", "TO UNDERSTAND IT (these do not decide)"];
  for (const r of ["bull", "bear", "sideways"]) L.push(...show(`the bot, ${r}`, bot.filter(e => e.regime === r)));
  L.push("", "Where should the order wait?");
  ORDERS.forEach((d, k) => {
    const later = mine.filter(e => e.t >= judgeFrom);
    L.push(`  ${d.name.toUpperCase()}: filled ${(100 * later.filter(e => e.deeper[k]).length / Math.max(1, later.length)).toFixed(0)}%, the bot used it in ${[...used.values()].filter(x => x === k).length} of ${used.size} months`,
      ...show(`always ${d.name}`, byDepth[k].taken));
  });
  await breathe();
  L.push("", "What did removing high scores do?", ...show("with scores of 7+, small discount", choose(atDepth(all, 0), names, judgeFrom, findDamage).taken));
  const passed = judgeTrades(bot).passed;
  L.push("", "=== THE DECISION ===", passed
    ? "PASSED: a proven profit after costs, in 2025 and in 2026. Chosen after seeing these years, so paper money first."
    : `NOT PASSED: total ${dollars(sum(bot))}, no proven profit in both 2025 and 2026.`);
  return L.join("\n");
}
