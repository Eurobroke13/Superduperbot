// =============================================================================
// THE LAST TEST (24 Dec 2026). The learning bot with three changes, all at once:
//   1. RSI divergence as a new source of trades: 1h divergence, 15m timing
//   2. limit orders: a better price and the lower fee, but some trades never fill
//   3. it throws out what does damage: every month, on closed trades only, each play
//      and each indicator with a PROVEN loss so far is dropped
//
// Fixed before any result was seen. Two bots decide, both trading bull, bear and
// sideways: one enters with limit orders, one decides every entry on 15m. Same rule
// as before: a proven profit after costs, and a profit in 2025 AND in 2026. These
// two years have now been used for many tests, so even a pass means paper money
// first. If it fails, the project ends (the user's decision).
// =============================================================================
import { CHART, JUDGE_FROM, NEW_DATA, choose, judgeTrades, lines } from "./combined-research.js";
import { MIN_TRADES, verdict } from "./research.js";

// Lost in both years of the 23 Dec research (chosen after seeing those years).
const LOST_TWICE = new Set(["mean-reversion long, sideways", "trend short, bear", "breakout long, bull", "momentum long, bull",
  "bull-pullback long, bull", "momentum short, bear", "liquidity-trap short, bear"]);
export const play = (e) => `${e.setup} ${e.signal}, ${e.regime}`;
const side = (e) => `${e.regime} ${e.signal}`;
const zero = (xs) => xs.map(x => ({ t: x.t, v: 0 }));
const values = (evs) => evs.map(e => ({ t: e.t, v: e.now }));

const avg = (xs) => xs.reduce((s, x) => s + x.v, 0) / Math.max(1, xs.length);
/** Proven worse? The slow range is only worked out when the plain average is worse at all. */
const worse = (a, b, cut) => {
  if (!(avg(a) < avg(b))) return false;
  for (const f of [x => x.t < cut, x => x.t >= cut]) if (!(avg(a.filter(f)) < avg(b.filter(f)))) return false;
  return verdict(a, b).word === "WORSE";
};
const middle = (xs) => xs.map(x => x.t).sort((a, b) => a - b)[xs.length >> 1];

/** What has done proven damage so far? 60+ trades, 95% range below zero, a loss in both halves. */
export function findDamage(past) {
  const dropped = [], plays = new Set(), tags = new Set();
  // Indicators first, each against the other trades of the same market and direction.
  // The other way round one bad indicator would take whole plays down with it.
  for (const g of new Set(past.map(side))) {
    const group = past.filter(e => side(e) === g), xs = values(group), cut = middle(xs), n = new Map();
    for (const e of group) for (const t of new Set(e.tags)) n.set(t, (n.get(t) || 0) + 1);
    for (const [tag, count] of n) {
      if (count < MIN_TRADES || group.length - count < MIN_TRADES) continue;
      const has = group.map(e => e.tags.includes(tag));
      if (worse(xs.filter((_, i) => has[i]), xs.filter((_, i) => !has[i]), cut)) { tags.add(`${g}|${tag}`); dropped.push(`indicator: ${tag} (${g})`); }
    }
  }
  const clean = (e) => !e.tags.some(t => tags.has(`${side(e)}|${t}`));
  const rest = past.filter(clean);
  for (const p of new Set(rest.map(play))) {
    const xs = values(rest.filter(e => play(e) === p));
    if (xs.length >= MIN_TRADES && worse(xs, zero(xs), middle(xs))) { plays.add(p); dropped.push(`play: ${p}`); }
  }
  return { dropped, keep: (e) => clean(e) && !plays.has(play(e)) };
}

/** The same proposals, entered on the 15m chart; no turn within 4 hours = no trade. */
export const on15m = (events) => events.filter(e => e.timed).map(e => ({ ...e, now: e.timed.net, held: e.timed.held }));
/** The same proposals as limit orders; the ones that never filled are no trades. */
export const asLimit = (events) => events.filter(e => e.limit).map(e => ({ ...e, now: e.limit.net, held: e.limit.held }));

/** Every entry decided on 15m: the bot's own plays after a dip and turn; divergences are timed on 15m already. */
export const all15m = (events) => [...on15m(events.filter(e => e.setup !== "rsi-divergence")), ...events.filter(e => e.setup === "rsi-divergence")];
const breathe = () => new Promise(r => setImmediate(r)); // lets the web server answer

export async function lastReport(events, coverage, judgeFrom = JUDGE_FROM) {
  const names = [...new Set([...CHART, "div1h", "div15", "divergence", ...NEW_DATA])];
  const inBot = events.filter(e => e.known && !["div-1h", "div-15m"].includes(e.group)); // those two only explain
  const limit = asLimit(inBot), main = choose(limit, names, judgeFrom, findDamage);
  await breathe();
  const quick = choose(all15m(inBot), names, judgeFrom, findDamage);
  await breathe();
  const later = (evs) => evs.filter(e => e.t >= judgeFrom);
  const L = ["=== THE LAST TEST ===",
    "The learning bot in bull, bear and sideways markets, with RSI divergence and automatic removal of what does damage.",
    "Averages per $1,000 of planned position, after costs.",
    `New data found for ${(100 * coverage.known / Math.max(1, coverage.total)).toFixed(0)}% of ${coverage.total} proposals. Limit orders filled: ${(100 * limit.length / Math.max(1, inBot.length)).toFixed(0)}%.`,
    "", "THE TWO THAT DECIDE", ...lines("the bot with limit orders", main.taken), ...lines("the bot with 15m entries", quick.taken),
    "", "TO UNDERSTAND IT (these do not decide)"];
  for (const r of ["bull", "bear", "sideways"]) L.push(...lines(`the bot with limit orders, ${r}`, main.taken.filter(e => e.regime === r)));
  for (const r of ["bull", "bear", "sideways"]) L.push(...lines(`the bot with 15m entries, ${r}`, quick.taken.filter(e => e.regime === r)));
  L.push("", "WHICH ENTRY IS BETTER? (the bot's own plays, no model, no divergence trades)");
  const own = later(inBot.filter(e => e.setup !== "rsi-divergence"));
  for (const r of ["bull", "bear", "sideways"]) {
    const xs = own.filter(e => e.regime === r), lim = asLimit(xs);
    L.push(`  ${r.toUpperCase()}`, ...lines("today's entry, market order", xs), ...lines("limit order, 0.25 ATR better", lim), ...lines("15m entry: dip, then 15m turns", on15m(xs)));
    for (const [name, f] of [["RSI divergence on 1h", e => e.div1h], ["RSI divergence on 15m", e => e.div15],
      ["15m already agrees", e => e.m15 === true], ["15m still against", e => e.m15 === false],
      ["15m and 30m both agree", e => e.m15 === true && e.m30 === true], ["in the Fibonacci zone", e => e.fib === true],
      ["a level close behind", e => e.back === true], ["no level close ahead", e => e.ahead === false]]) {
      L.push(...lines(`limit order + ${name}`, lim.filter(f)));
    }
  }
  L.push("  By score, 15m entry, all markets:");
  for (const [a, b] of [[5, 6], [6, 7], [7, 99]]) L.push(...lines(`score ${a}${b < 99 ? ` to ${b}` : "+"}`, on15m(own).filter(e => e.score >= a && e.score < b)));
  await breathe();
  L.push("", "What does each change add? (to the bot with limit orders)",
    ...lines("without removing anything", choose(limit, names, judgeFrom).taken),
    ...lines("market orders instead of limit orders", choose(inBot, names, judgeFrom, findDamage).taken),
    ...lines("without RSI divergence trades", choose(limit.filter(e => e.setup !== "rsi-divergence"), names, judgeFrom, findDamage).taken));
  // The user's version: throw out once whatever was bad. Judged on the same years it
  // always looks better, so it is shown next to the fair check and never decides.
  const Y26 = Date.parse("2026-01-01T00:00:00Z"), hindsight = findDamage(later(limit));
  const bad2025 = findDamage(later(limit).filter(e => e.t + (e.held + 1) * 3600000 <= Y26));
  L.push("", "THROWING OUT WHAT WAS BAD, ONCE",
    ...lines("bad in 2025 and 2026 thrown out, same years (flattering)", choose(limit, names, judgeFrom, () => hindsight).taken),
    ...lines("the seven strategies that lost twice thrown out (flattering)", choose(limit, names, judgeFrom, () => ({ keep: (e) => !LOST_TWICE.has(play(e)), dropped: [] })).taken),
    "  Fair check: only 2025 decides what goes, then we look at 2026",
    ...lines("2026 with nothing thrown out", choose(limit, names, Y26).taken),
    ...lines("2026 without what was bad in 2025", choose(limit, names, Y26, () => bad2025).taken),
    "  The list, bad over 2025 and 2026 together:",
    ...(hindsight.dropped.length ? hindsight.dropped.map(d => `    ${d}${bad2025.dropped.includes(d) ? "  (already proven bad in 2025)" : ""}`) : ["    nothing had proven damage"]));
  await breathe();
  L.push("", "RSI divergence on its own, no model");
  for (const [g, name] of [["div-both", "1h signal with 15m timing"], ["div-1h", "1h alone"], ["div-15m", "15m alone"]]) {
    const xs = later(events.filter(e => e.group === g));
    L.push(...lines(`${name}, market orders`, xs), ...lines(`${name}, limit orders`, asLimit(xs)));
  }
  L.push("", "WHAT THE BOT THREW OUT, and in how many of the months");
  const count = new Map();
  for (const f of main.fits) for (const d of f.dropped) count.set(d, (count.get(d) || 0) + 1);
  const now = new Set(main.fits.at(-1)?.dropped || []);
  for (const [d, n] of [...count].sort((a, b) => b[1] - a[1])) L.push(`  ${d.padEnd(62)} ${n} of ${main.fits.length}${now.has(d) ? "  (out today)" : ""}`);
  if (!count.size) L.push("  nothing had proven damage");
  const thrown = limit.filter(e => e.t >= judgeFrom && !main.keptAt(e));
  if (thrown.length) L.push(...lines("the trades it refused for that reason", thrown));
  const won = [["the bot with limit orders", main], ["the bot with 15m entries", quick]].filter(([, r]) => judgeTrades(r.taken).passed).map(([n]) => n);
  L.push("", "=== THE DECISION ===", won.length
    ? `CONTINUE: ${won.join(" and ")} made a proven profit after costs, in 2025 and in 2026. Paper money first.`
    : "STOP: neither bot has a proven profit in 2025 and 2026 after costs.");
  return L.join("\n");
}
