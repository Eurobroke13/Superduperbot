// =============================================================================
// LIMIT ORDERS ONLY (the user's version, 24 Dec 2026): the learning bot without RSI
// divergence trades and without scores of 7+, every entry a waiting limit order.
// Where the order waits is learned: three fixed discounts, the nearest support (or
// resistance for shorts), or the 24h VWAP. Each month the bot uses the one that earned
// most per proposal on trades already closed. No fill, or no such level, earns 0.
//
// Two bots, same proposals: one lets winners run (30% at 2 ATR, 30% of the rest at 3.5
// ATR, then a stop 2 ATR behind the best price), one keeps the live final target, which
// usually sells everything at 4 ATR or at the nearest resistance.
//
// This version was chosen AFTER seeing the last test on the same two years, so a
// good result here is weaker evidence than the numbers suggest.
// =============================================================================
import { CHART, JUDGE_FROM, NEW_DATA, choose, judgeTrades, lines, withLimits } from "./combined-research.js";
import { monthOf } from "./flow-research.js";
import { ORDERS, HOUR, verdict } from "./research.js";
import { findDamage } from "./last-research.js";

export const MAX_SCORE = 7;
const breathe = () => new Promise(r => setImmediate(r));
const dollars = (x) => `${x < 0 ? "-" : "+"}$${Math.abs(x).toFixed(0)}`;
const cents = (pct) => `${pct < 0 ? "-" : "+"}$${Math.abs(pct * 10).toFixed(2)}`; // per $1,000 trade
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
    `    the best 10 trades made ${dollars([...list].sort((a, b) => b.now - a.now).slice(0, 10).reduce((s, e) => s + e.now * 10, 0))}, the other ${Math.max(0, list.length - 10)} ${dollars([...list].sort((a, b) => b.now - a.now).slice(10).reduce((s, e) => s + e.now * 10, 0))}`,
    `    worst drop ${dollars(-drop)}, ${won} of ${months.size} months with a profit`];
}

/** One bot: trades with every kind of order, and each month uses the kind that had worked best. */
async function runBot(mine, names, judgeFrom) {
  const byDepth = [], used = new Map();
  for (let k = 0; k < ORDERS.length; k++) { byDepth.push(choose(atDepth(mine, k), names, judgeFrom, findDamage)); await breathe(); }
  for (const m of new Set(mine.filter(e => e.t >= judgeFrom).map(e => monthOf(e.t)))) used.set(m, bestDepth(mine, Date.parse(`${m}-01T00:00:00Z`)));
  return { byDepth, used, bot: withLimits(byDepth.flatMap((r, k) => r.taken.filter(e => used.get(monthOf(e.t)) === k)).sort((a, b) => a.t - b.t)) };
}

export async function simpleReport(events, judgeFrom = JUDGE_FROM) {
  const names = [...new Set([...CHART, ...NEW_DATA])];
  const all = events.filter(e => e.known && e.deeper), mine = all.filter(e => e.score < MAX_SCORE);
  const { byDepth, used, bot } = await runBot(mine, names, judgeFrom);
  // The same bot and proposals; only what happens to the winners differs.
  const free = mine.map(e => ({ ...e, deeper: e.runners })), run = await runBot(free, names, judgeFrom);
  const show = (name, list) => (list.length ? [...money(name, list), ...lines(name, list)] : lines(name, list));
  const L = ["=== LIMIT ORDERS ONLY ===",
    "The learning bot, bull, bear and sideways. No RSI divergence trades, no scores of 7+, every entry a limit order.",
    "Totals with $1,000 in every trade and at most 10 open at once, after fees and slippage. Funding fees are not included.",
    "", "THE TWO THAT DECIDE", ...show("winners run", run.bot), ...show("today's final target", bot),
    "", "TO UNDERSTAND IT (these do not decide)"];
  for (const r of ["bull", "bear", "sideways"]) L.push(...show(`winners run, ${r}`, run.bot.filter(e => e.regime === r)), ...show(`today's final target, ${r}`, bot.filter(e => e.regime === r)));
  L.push("", "Is letting winners run better? (exactly the same trades, no model)");
  ORDERS.forEach((d, k) => {
    const both = mine.filter(e => e.t >= judgeFrom && e.deeper[k] && e.runners[k]), as = (key) => both.map(e => ({ t: e.t, v: e[key][k].net }));
    if (!both.length) return L.push(`  ${d.name}: no trades`);
    const v = verdict(as("runners"), as("deeper")), mean = (key) => as(key).reduce((s, x) => s + x.v, 0) / both.length;
    L.push(`  ${d.name}: ${both.length} trades, winners run ${cents(mean("runners"))}, today ${cents(mean("deeper"))}`,
      `    → ${v.word}: ${cents(v.diff)} per trade (likely range ${cents(v.lo)} to ${cents(v.hi)}; first half ${cents(v.first)}, second half ${cents(v.second)})`);
  });
  L.push("", "Where should the order wait?");
  ORDERS.forEach((d, k) => {
    const later = mine.filter(e => e.t >= judgeFrom);
    L.push(`  ${d.name.toUpperCase()}: filled ${(100 * later.filter(e => e.deeper[k]).length / Math.max(1, later.length)).toFixed(0)}%, used in ${[run.used, used].map(u => [...u.values()].filter(x => x === k).length).join(" and ")} of ${used.size} months (winners run / today)`,
      ...show(`winners run, always ${d.name}`, run.byDepth[k].taken), ...show(`today's final target, always ${d.name}`, byDepth[k].taken));
  });
  await breathe();
  L.push("", "What did removing high scores do?", ...show("with scores of 7+, small discount", choose(atDepth(all, 0), names, judgeFrom, findDamage).taken));
  const won = [["letting winners run", run.bot], ["today's final target", bot]].filter(([, b]) => judgeTrades(b).passed).map(([n]) => n);
  L.push("", "=== THE DECISION ===", won.length
    ? `PASSED (${won.join(" and ")}): a proven profit after costs, in 2025 and in 2026. Chosen after seeing these years, so paper money first.`
    : `NOT PASSED: winners run ${dollars(sum(run.bot))}, today's final target ${dollars(sum(bot))}, no proven profit in both 2025 and 2026.`);
  return L.join("\n");
}
