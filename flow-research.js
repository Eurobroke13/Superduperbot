// =============================================================================
// TEST 1: NEW INFORMATION. Places no trades, touches no database.
//
// Everything the bot knows today comes from past prices and volume. This asks
// whether three other things predict which coins do better than the rest:
//   flow      who is pushing: aggressive buyers or aggressive sellers
//   funding   what longs pay shorts
//   crowding  open interest, and how many accounts are already long
//
// Fixed before any result was seen. Do not change afterwards to rescue it:
//   - Binance futures history (free, keeps coins that later died). Each month:
//     the 50 coins traded most in the month BEFORE.
//   - Every 8 hours (00, 08, 16 UTC) one linear model ranks the coins by expected
//     return over the next 24h, against each other. Buy the top 20%, short the
//     bottom 20%, equal amounts. Each choice is held 24h, a third is renewed
//     every 8h. Orders fill 5 minutes after the data.
//   - The model is refitted each month on the past only, and judged on the
//     following month. Judged period: January 2025 onwards.
//   - Costs: taker fee + slippage on what is bought and sold, and real funding.
//   - Only "all three together" decides. The rest is shown to understand it.
//
// Known limits: taker flow in the first MINUTE of each quarter hour stands in
// for the first 10 seconds of the published study; prices are Binance's, the bot
// trades on OKX, where a few of these coins do not exist.
// =============================================================================
import http from "node:http";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";
import { FRICTION_CONFIG } from "./bot/friction.js";
import { HOUR, labelHours, mean, storedHistory, verdict } from "./research.js";
import { openStore } from "./research-store.js";

const DAY = 24 * HOUR;
export const STEP = 8 * HOUR;
const HOLD_STEPS = 3;
const TOP = Number(process.env.FLOW_COINS || 50);
const COST = FRICTION_CONFIG.takerFeePct + 0.0003;
const SHARE = 0.2;
const MIN_COINS = 20;
const HOST = "https://data.binance.vision/data/futures/um";
const LISTING = "https://s3-ap-northeast-1.amazonaws.com/data.binance.vision";
const NOT_COINS = /^(USDC|FDUSD|TUSD|BUSD|USDP|USD1|USDE|RLUSD|XUSD|EUR|BTCDOM|DEFI|FOOTBALL|BLUEBIRD|ALL)USDT$/;

const FAMILIES = {
  flow: ["flow4h", "flow24h", "flow72h", "quarter4h", "quarter24h"],
  funding: ["fundingNow", "funding7d"],
  crowding: ["oi24h", "oi72h", "accountsLong", "accountsLong24h", "topTradersLong"],
  past: ["ret24h", "ret72h", "ret168h", "vol168h"]
};
export const FEATURES = Object.values(FAMILIES).flat();

// ── Files ────────────────────────────────────────────────────────────────────
/** The single file inside a zip. Sizes come from the central directory. */
export function unzip(buf) {
  let e = buf.length - 22;
  while (e >= 0 && buf.readUInt32LE(e) !== 0x06054b50) e--;
  if (e < 0) throw new Error("not a zip file");
  const c = buf.readUInt32LE(e + 16);
  if (buf.readUInt32LE(c) !== 0x02014b50) throw new Error("bad zip directory");
  const method = buf.readUInt16LE(c + 10), size = buf.readUInt32LE(c + 20), at = buf.readUInt32LE(c + 42);
  const from = at + 30 + buf.readUInt16LE(at + 26) + buf.readUInt16LE(at + 28);
  const body = buf.subarray(from, from + size);
  return (method === 0 ? body : zlib.inflateRawSync(body)).toString("latin1");
}

/** Rows of a CSV by column name; `names` is used when the file has no header. */
function* rows(text, names) {
  let from = 0, col = names;
  while (from < text.length) {
    let to = text.indexOf("\n", from);
    if (to < 0) to = text.length;
    const line = text.slice(from, to).trim();
    from = to + 1;
    if (!line) continue;
    const cells = line.split(",");
    if (/[a-z]/i.test(cells[0])) { col = cells.map(x => x.trim()); continue; }
    yield { cells, col };
  }
}
const ms = (x) => { const n = Number(x); return n > 1e14 ? Math.floor(n / 1000) : n; };
const KLINE = ["open_time", "open", "high", "low", "close", "volume", "close_time", "quote_volume", "count", "taker_buy_volume", "taker_buy_quote_volume", "ignore"];

// One hour of one coin: price 5 min in, last price, value traded, bought by takers,
// and the same two for the first minute of each quarter hour.
const FIELD = { fill: 0, last: 1, value: 2, buy: 3, qValue: 4, qBuy: 5 };
const WIDTH = 6;

/** 1-minute candles → hourly numbers, written into the coin's own table. */
export function addMinutes(text, coin) {
  for (const { cells: c, col } of rows(text, KLINE)) {
    const t = ms(c[0]), h = Math.floor(t / HOUR), minute = Math.floor(t / 60000) % 60;
    let r = coin.hours.get(h);
    if (!r) coin.hours.set(h, r = new Float64Array(WIDTH));
    const qv = +c[col === KLINE ? 7 : col.indexOf("quote_volume")], tb = +c[col === KLINE ? 10 : Math.max(col.indexOf("taker_buy_quote_volume"), 10)];
    if (!r[FIELD.fill] && minute >= 5) r[FIELD.fill] = +c[1];
    r[FIELD.last] = +c[4];
    r[FIELD.value] += qv; r[FIELD.buy] += tb;
    if (minute % 15 === 0) { r[FIELD.qValue] += qv; r[FIELD.qBuy] += tb; }
  }
}
export function addFunding(text, coin) {
  for (const { cells, col } of rows(text, ["calc_time", "funding_interval_hours", "last_funding_rate"])) {
    const at = (n) => cells[col.indexOf(n)];
    coin.funding.push({ t: Math.round(ms(at("calc_time")) / 60000) * 60000, rate: +at("last_funding_rate"), per8h: +at("last_funding_rate") * 8 / (+at("funding_interval_hours") || 8) });
  }
}
/** Open interest and account ratios: the last reading at least 5 min old at each hour. */
export function addMetrics(text, coin) {
  for (const { cells, col } of rows(text, ["create_time", "symbol", "sum_open_interest", "sum_open_interest_value", "count_toptrader_long_short_ratio", "sum_toptrader_long_short_ratio", "count_long_short_ratio", "sum_taker_long_short_vol_ratio"])) {
    const t = /^\d+$/.test(cells[0]) ? ms(cells[0]) : Date.parse(`${cells[0].trim().replace(" ", "T")}Z`);
    if (!Number.isFinite(t)) continue;
    const at = (n) => +cells[col.indexOf(n)] || NaN;
    const usable = Math.ceil((t + 5 * 60000) / HOUR); // first full hour that may use it
    const old = coin.metrics.get(usable);
    if (!old || old[3] <= t) coin.metrics.set(usable, [at("sum_open_interest"), at("count_long_short_ratio"), at("sum_toptrader_long_short_ratio"), t]);
  }
}

// ── What is known at time T ──────────────────────────────────────────────────
const NONE = NaN;
export function featuresAt(coin, T) {
  const H = T / HOUR; // hour H starts at T, so H-1 is the last finished one
  const sum = (n, a, b) => {
    let x = 0, y = 0, have = 0;
    for (let k = 1; k <= n; k++) { const r = coin.hours.get(H - k); if (r) { x += r[a]; y += r[b]; have++; } }
    return have >= n * 0.9 && y > 0 ? 2 * x / y - 1 : NONE;
  };
  const price = (k) => coin.hours.get(H - 1 - k)?.[FIELD.last] || NONE;
  const now = price(0), ret = (n) => Math.log(now / price(n));
  const m = (k) => coin.metrics.get(H - k);
  const m0 = m(0) || m(1) || m(2);
  let vol = 0, n = 0;
  for (let k = 0; k < 168; k++) { const r = Math.log(price(k) / price(k + 1)); if (Number.isFinite(r)) { vol += r * r; n++; } }
  vol = n > 120 ? Math.sqrt(vol / n) : NONE;
  const paid = []; // newest first
  for (let i = coin.funding.length - 1; i >= 0 && coin.funding[i].t > T - 7 * DAY; i--) if (coin.funding[i].t <= T) paid.push(coin.funding[i].per8h);
  return {
    flow4h: sum(4, FIELD.buy, FIELD.value), flow24h: sum(24, FIELD.buy, FIELD.value), flow72h: sum(72, FIELD.buy, FIELD.value),
    quarter4h: sum(4, FIELD.qBuy, FIELD.qValue), quarter24h: sum(24, FIELD.qBuy, FIELD.qValue),
    fundingNow: paid[0] ?? NONE, funding7d: paid.length ? mean(paid) : NONE,
    oi24h: Math.log(m0?.[0] / m(24)?.[0]), oi72h: Math.log(m0?.[0] / m(72)?.[0]),
    accountsLong: Math.log(m0?.[1]), accountsLong24h: Math.log(m0?.[1] / m(24)?.[1]), topTradersLong: Math.log(m0?.[2]),
    ret24h: ret(24), ret72h: ret(72), ret168h: ret(168), vol168h: vol
  };
}

/** Same scale for every input: position among the coins at that moment, -0.5 to 0.5. */
export function ranks(xs) {
  const ok = xs.map((x, i) => [x, i]).filter(([x]) => Number.isFinite(x)).sort((a, b) => a[0] - b[0]);
  const out = new Array(xs.length).fill(0);
  for (let i = 0; i < ok.length;) { // equal values share a position
    let j = i;
    while (j < ok.length && ok[j][0] === ok[i][0]) j++;
    for (let k = i; k < j; k++) out[ok[k][1]] = ok.length > 1 ? ((i + j - 1) / 2) / (ok.length - 1) - 0.5 : 0;
    i = j;
  }
  return out;
}

/** Price a trade placed at T gets: 5 minutes later. A dead coin leaves at its last price. */
const fill = (coin, T) => coin.hours.get(T / HOUR)?.[FIELD.fill] || NONE;
function exitPrice(coin, T, from) {
  const p = fill(coin, T);
  if (p > 0) return p;
  for (let h = T / HOUR - 1; h >= from / HOUR; h--) { const r = coin.hours.get(h); if (r?.[FIELD.last]) return r[FIELD.last]; }
  return NONE;
}
export const monthOf = (t) => new Date(t).toISOString().slice(0, 7);
export const addMonth = (m, n) => monthOf(Date.UTC(+m.slice(0, 4), +m.slice(5) - 1 + n, 1));

/** members: month → symbols. Returns one entry per 8 hours. */
export function buildPanel(coins, members, from, to) {
  const panel = [];
  for (let T = Math.ceil(from / STEP) * STEP; T + STEP <= to; T += STEP) {
    const list = (members.get(monthOf(T)) || []).filter(s => fill(coins.get(s) || { hours: new Map() }, T) > 0);
    if (list.length < MIN_COINS) continue;
    const raw = list.map(s => featuresAt(coins.get(s), T));
    const X = FEATURES.map(f => ranks(raw.map(r => r[f])));
    const p0 = list.map(s => fill(coins.get(s), T));
    const day = T + HOLD_STEPS * STEP <= to ? list.map((s, i) => exitPrice(coins.get(s), T + HOLD_STEPS * STEP, T) / p0[i] - 1) : null;
    panel.push({ T, list, x: list.map((_, i) => FEATURES.map((_, k) => X[k][i])), y: day && ranks(day) });
  }
  return panel;
}

// ── The model: ridge regression, refitted monthly on the past ────────────────
export function solve(A, b) {
  const n = b.length, M = A.map((r, i) => [...r, b[i]]);
  for (let c = 0; c < n; c++) {
    let p = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[p][c])) p = r;
    [M[c], M[p]] = [M[p], M[c]];
    for (let r = 0; r < n; r++) if (r !== c) { const f = M[r][c] / M[c][c]; for (let k = c; k <= n; k++) M[r][k] -= f * M[c][k]; }
  }
  return M.map((r, i) => r[n] / r[i]);
}

/** T → Map(symbol → weight). Months before `judgeFrom` are only learned from. */
export function walkForward(panel, features, judgeFrom) {
  const idx = features.map(f => FEATURES.indexOf(f)), K = idx.length;
  const A = Array.from({ length: K }, () => new Array(K).fill(0)), b = new Array(K).fill(0);
  let n = 0, learned = 0, month = null, w = null;
  const targets = new Map(), fits = [];
  for (const step of panel) {
    if (step.T < judgeFrom) continue;
    if (monthOf(step.T) !== month) {
      month = monthOf(step.T);
      // Only days whose 24h result was complete before this moment.
      while (learned < panel.length && panel[learned].T + HOLD_STEPS * STEP + HOUR <= step.T) {
        const s = panel[learned++];
        if (s.y) s.x.forEach((row, i) => {
          for (let p = 0; p < K; p++) { b[p] += row[idx[p]] * s.y[i]; for (let q = 0; q < K; q++) A[p][q] += row[idx[p]] * row[idx[q]]; }
          n++;
        });
      }
      w = n >= 100 * MIN_COINS ? solve(A.map((r, i) => r.map((v, j) => v + (i === j ? n * 0.01 : 0))), b) : null;
      if (w) fits.push({ month, w });
    }
    if (!w) continue;
    const score = step.x.map(row => idx.reduce((s, k, i) => s + row[k] * w[i], 0));
    const order = step.list.map((s, i) => [score[i], s]).sort((p, q) => p[0] - q[0] || (p[1] < q[1] ? -1 : 1));
    const k = Math.floor(order.length * SHARE), t = new Map();
    for (const [, s] of order.slice(-k)) t.set(s, 1 / (2 * k));
    for (const [, s] of order.slice(0, k)) t.set(s, -1 / (2 * k));
    targets.set(step.T, t);
  }
  return { targets, fits, features };
}

/** Holds the average of the last three choices. One result per day, % of the money used. */
export function simulate(targets, coins, to) {
  const days = new Map();
  let held = new Map();
  const at = (T) => { const d = Math.floor(T / DAY) * DAY; if (!days.has(d)) days.set(d, { t: d, v: 0, gross: 0, cost: 0, funding: 0 }); return days.get(d); };
  const times = [...targets.keys()].sort((a, b) => a - b);
  if (!times.length) return [];
  const end = times.at(-1) + HOLD_STEPS * STEP;
  for (let T = times[0]; T <= end; T += STEP) {
    const next = new Map();
    for (let k = 0; k < HOLD_STEPS; k++) for (const [s, w] of targets.get(T - k * STEP) || []) {
      if (T + STEP <= to && fill(coins.get(s), T) > 0) next.set(s, (next.get(s) || 0) + w / HOLD_STEPS);
    }
    let moved = 0;
    for (const s of new Set([...held.keys(), ...next.keys()])) moved += Math.abs((next.get(s) || 0) - (held.get(s) || 0));
    const day = at(Math.min(T, end - STEP, to - STEP));
    day.cost += moved * COST * 100;
    held = next;
    for (const [s, w] of held) {
      const c = coins.get(s), r = exitPrice(c, T + STEP, T) / fill(c, T) - 1;
      if (Number.isFinite(r)) day.gross += w * r * 100;
      for (const f of c.funding) if (f.t > T && f.t <= T + STEP) day.funding -= w * f.rate * 100; // longs pay when positive
    }
  }
  return [...days.values()].map(d => ({ ...d, v: d.gross + d.funding - d.cost })).sort((a, b) => a.t - b.t);
}

// ── Report ───────────────────────────────────────────────────────────────────
const usd = (pct) => `${pct < 0 ? "-" : "+"}$${Math.abs(pct * 10).toFixed(2)}`; // per $1,000
export function judge(days) {
  const r = verdict(days, days.map(d => ({ t: d.t, v: 0 })));
  const years = [...new Set(days.map(d => new Date(d.t).getUTCFullYear()))].map(y => [y, days.filter(d => new Date(d.t).getUTCFullYear() === y)]);
  const both = years.length >= 2 && years.every(([, x]) => mean(x.map(d => d.v)) > 0);
  return { ...r, years, word: r.word === "BETTER" ? (both ? "MAKES MONEY" : "NO PROOF") : r.word === "WORSE" ? "LOSES MONEY" : r.word === "NO PROOF" ? r.word : "TOO FEW DAYS" };
}
function lines(name, days) {
  if (!days.length) return [`  ${name}: no days`];
  const r = judge(days), avg = (k) => mean(days.map(d => d[k]));
  const won = 100 * days.filter(d => d.v > 0).length / days.length;
  return [
    `  ${name}: average ${usd(avg("v"))} a day, ${days.length} days, won ${won.toFixed(0)}%`,
    `    prices ${usd(avg("gross"))}, funding ${usd(avg("funding"))}, costs ${usd(-avg("cost"))}   |   ${r.years.map(([y, x]) => `${y}: ${usd(mean(x.map(d => d.v)))}`).join(", ")}`,
    `    → ${r.word} (likely range ${usd(r.lo)} to ${usd(r.hi)}; first half ${usd(r.first)}, second half ${usd(r.second)})`
  ];
}
export function flowReport(results, info) {
  const main = results.get("all three together").days;
  let sum = 0, peak = 0, drop = 0;
  const months = new Map();
  for (const d of main) { sum += d.v; peak = Math.max(peak, sum); drop = Math.max(drop, peak - sum); months.set(monthOf(d.t), (months.get(monthOf(d.t)) || 0) + d.v); }
  const day = (t) => new Date(t).toISOString().slice(0, 10);
  const L = [
    "=== TEST 1: NEW INFORMATION (who is pushing, funding, crowding) ===",
    `${info.coins} different coins, the ${TOP} most traded each month, including coins that later died`,
    `Judged ${main.length ? `${day(main[0].t)} to ${day(main.at(-1).t)}` : "on nothing"}; the model only ever learned from earlier days.`,
    "Money is per $1,000 in total, half bought and half shorted, after fees, slippage and funding.",
    "",
    "THE ONE THAT DECIDES",
    ...lines("all three together", main),
    `    total ${usd(sum)}, worst drop -$${(drop * 10).toFixed(0)}, ${[...months.values()].filter(x => x > 0).length} of ${months.size} months positive`,
    "",
    "TO UNDERSTAND IT (these do not decide)"
  ];
  for (const [name, r] of results) if (name !== "all three together") L.push(...lines(name, r.days));
  if (info.labels) {
    L.push("", "The deciding one, by market label at the start of the day");
    for (const lab of ["bull", "bear", "sideways"]) L.push(...lines(lab, main.filter(d => info.labels.get(d.t)?.fixed === lab)));
  }
  const fit = results.get("all three together");
  L.push("", "What the model learned (last month's weights; plus = buy coins where this is high)");
  const last = fit.fits.at(-1)?.w || [];
  for (const [f, w] of fit.features.map((f, i) => [f, last[i] ?? 0]).sort((a, b) => Math.abs(b[1]) - Math.abs(a[1]))) L.push(`  ${f.padEnd(18)} ${w >= 0 ? "+" : ""}${w.toFixed(4)}`);
  const word = judge(main).word;
  L.push("", word === "MAKES MONEY"
    ? "FINAL ANSWER, TEST 1: PASSED. It made money after costs in every year, with proof. Next step: the same rules on paper."
    : `FINAL ANSWER, TEST 1: FAILED (${word}). New information does not make this bot profitable.`,
  "=== END OF TEST 1 ===");
  return L.join("\n");
}

// ── Download ─────────────────────────────────────────────────────────────────
export async function getFile(url) {
  let last = "";
  for (let i = 0; i < 6; i++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(60000) });
      if (res.status === 404) return null;
      if (res.ok) return Buffer.from(await res.arrayBuffer());
      last = `HTTP ${res.status}`;
      if (res.status === 403 || res.status === 451) break;
    } catch (err) { last = err.message; }
    await new Promise(r => setTimeout(r, 700 * (i + 1)));
  }
  throw new Error(`${last} from ${url}`);
}
async function pool(jobs, size, run, tick = () => {}) {
  let i = 0, done = 0;
  await Promise.all(Array.from({ length: size }, async () => { while (i < jobs.length) { await run(jobs[i++]); tick(++done); } }));
}
export async function listSymbols(get = getFile) {
  const out = [];
  let marker = "";
  for (;;) {
    const xml = (await get(`${LISTING}?delimiter=/&prefix=data/futures/um/monthly/klines/${marker && `&marker=${encodeURIComponent(marker)}`}`)).toString();
    const found = [...xml.matchAll(/<Prefix>data\/futures\/um\/monthly\/klines\/([^/<]+)\/<\/Prefix>/g)].map(m => m[1]);
    out.push(...found);
    if (!/<IsTruncated>true/.test(xml) || !found.length) break;
    marker = xml.match(/<NextMarker>([^<]+)/)?.[1] || `data/futures/um/monthly/klines/${found.at(-1)}/`;
  }
  return [...new Set(out)].filter(s => /^[A-Z0-9]+USDT$/.test(s) && !NOT_COINS.test(s));
}

const daysOf = (m) => new Date(Date.UTC(+m.slice(0, 4), +m.slice(5), 0)).getUTCDate();
const NO_STORE = { on: false, getJson: () => null, setJson: () => {} };

/** Everything needed of one coin in one month; a finished month never changes. */
export async function coinMonth(get, s, m) {
  const c = { hours: new Map(), funding: [], metrics: new Map() }, missing = { minutes: 0, funding: 0, crowding: 0 };
  const f = await get(`${HOST}/monthly/klines/${s}/1m/${s}-1m-${m}.zip`);
  if (!f) return { hours: [], funding: [], metrics: [], missing: { minutes: 1, funding: 1, crowding: daysOf(m) } };
  addMinutes(unzip(f), c);
  const g = await get(`${HOST}/monthly/fundingRate/${s}/${s}-fundingRate-${m}.zip`);
  if (g) addFunding(unzip(g), c); else missing.funding = 1;
  await pool(Array.from({ length: daysOf(m) }, (_, i) => `${m}-${String(i + 1).padStart(2, "0")}`), 8, async (d) => {
    const x = await get(`${HOST}/daily/metrics/${s}/${s}-metrics-${d}.zip`);
    if (x) addMetrics(unzip(x), c); else missing.crowding++;
  });
  return { hours: [...c.hours].map(([h, r]) => [h, ...r]), funding: c.funding, metrics: [...c.metrics].map(([h, r]) => [h, ...r]), missing };
}

/** months: every month needed. The first one only decides who is in the second. */
export async function load(months, { get = getFile, say = () => {}, store = NO_STORE } = {}) {
  const every = (n, total, what) => (d) => { if (d % n === 0 || d === total) say(`${what} ${d}/${total}, memory ${Math.round(process.memoryUsage().rss / 1048576)} MB`); };
  const volume = new Map();
  for (const m of months.slice(0, -1)) { const kept = store.getJson(`volume-${m}`); if (kept) volume.set(m, kept); }
  const need = months.slice(0, -1).filter(m => !volume.has(m));
  if (need.length) {
    const symbols = await listSymbols(get);
    say(`Binance history lists ${symbols.length} coins, dead ones included`);
    for (const m of need) volume.set(m, []);
    const daily = symbols.flatMap(s => need.map(m => [s, m]));
    await pool(daily, 40, async ([s, m]) => {
      const f = await get(`${HOST}/monthly/klines/${s}/1d/${s}-1d-${m}.zip`);
      if (!f) return;
      let days = 0, value = 0;
      for (const { cells } of rows(unzip(f), KLINE)) { days++; value += +cells[7]; }
      if (days >= 25) volume.get(m).push([value, s]);
    }, every(4000, daily.length, "Trading volumes"));
    for (const m of need) store.setJson(`volume-${m}`, volume.get(m));
  }
  const members = new Map();
  for (const m of months.slice(1)) members.set(m, [...volume.get(addMonth(m, -1))].sort((a, b) => b[0] - a[0]).slice(0, TOP).map(x => x[1]));

  // A member also needs the month before, for the 7-day look back.
  const wanted = new Set();
  for (const [m, list] of members) for (const s of list) { wanted.add(`${s}|${m}`); wanted.add(`${s}|${addMonth(m, -1)}`); }
  const coins = new Map(), missing = { minutes: 0, funding: 0, crowding: 0 };
  const jobs = [...wanted].map(k => k.split("|"));
  let kept = 0, days = 0;
  for (const [s] of jobs) if (!coins.has(s)) coins.set(s, { hours: new Map(), funding: [], metrics: new Map() });
  await pool(jobs, 6, async ([s, m]) => {
    let part = store.getJson(`flow-${s}-${m}`);
    if (part) kept++;
    else store.setJson(`flow-${s}-${m}`, part = await coinMonth(get, s, m));
    const c = coins.get(s);
    for (const [h, ...r] of part.hours) c.hours.set(h, Float64Array.from(r));
    for (const [h, ...r] of part.metrics) { const old = c.metrics.get(h); if (!old || old[3] <= r[3]) c.metrics.set(h, r.map(v => v ?? NaN)); }
    c.funding.push(...part.funding);
    for (const k of Object.keys(missing)) missing[k] += part.missing[k];
    days += daysOf(m);
    await new Promise(r => setImmediate(r));
  }, every(50, jobs.length, "Prices, funding and crowding, coin-months"));
  for (const c of coins.values()) c.funding.sort((a, b) => a.t - b.t);
  say(`From storage: ${kept} of ${jobs.length}. Not available: ${missing.minutes} of ${jobs.length} price files, ${missing.funding} of ${jobs.length} funding files, ${missing.crowding} of ${days} crowding files`);
  if (missing.minutes > jobs.length * 0.1 || missing.funding > jobs.length * 0.1 || missing.crowding > days * 0.2) throw new Error("too much history is missing to judge anything");
  return { coins, members };
}

export function runAll(coins, members, from, judgeFrom, to) {
  const panel = buildPanel(coins, members, from, to);
  const run = (fs) => { const r = walkForward(panel, fs, judgeFrom); return { ...r, days: simulate(r.targets, coins, to) }; };
  const { flow, funding, crowding, past } = FAMILIES;
  return new Map([
    ["all three together", run([...flow, ...funding, ...crowding, ...past])],
    ["only who is pushing (flow)", run(flow)],
    ["only funding", run(funding)],
    ["only crowding", run(crowding)],
    ["only past prices (what the bot has today)", run(past)]
  ]);
}

async function main() {
  let status = "starting";
  const server = http.createServer((_, res) => { res.setHeader("Content-Type", "text/plain; charset=utf-8"); res.end(status); });
  server.listen(process.env.PORT || 8080);
  const say = (m) => { status = m; console.log(m); };
  process.on("SIGTERM", () => { console.error(`TEST 1 STOPPED BY THE HOST, memory ${Math.round(process.memoryUsage().rss / 1048576)} MB, at: ${status}`); process.exit(0); });

  // Whole months only: Binance publishes a month's files once it is over.
  const lastMonth = addMonth(monthOf(Date.now()), -1);
  const first = process.env.FLOW_FROM || "2024-06", judgeMonth = process.env.FLOW_JUDGE || "2025-01";
  const months = [];
  for (let m = addMonth(first, -1); m <= lastMonth; m = addMonth(m, 1)) months.push(m);
  const start = (m) => Date.parse(`${m}-01T00:00:00Z`);
  say(`Test 1 started: new information, learning from ${first}, judged from ${judgeMonth} to ${lastMonth}. Nothing here can trade.`);
  const store = openStore();
  say(store.on ? "Storage found: only what is new is downloaded" : "No storage: downloading everything");
  const { coins, members } = await load(months, { say, store });
  const to = start(addMonth(lastMonth, 1));
  let labels = null;
  try {
    const btc1d = await storedHistory(store, "BTC-USDT-SWAP", "1Dutc", DAY, start(judgeMonth) - 520 * DAY);
    const btc1h = await storedHistory(store, "BTC-USDT-SWAP", "1H", HOUR, start(judgeMonth) - 30 * DAY);
    labels = labelHours(btc1h, btc1d, btc1h.map(c => c.time + HOUR).filter(T => T >= start(judgeMonth)));
  } catch (err) { say(`No market labels: ${err.message}`); }
  say("Fitting the model month by month...");
  const results = runAll(coins, members, start(first), start(judgeMonth), to);
  const text = flowReport(results, { coins: coins.size, labels });
  (await import("./combined-research.js")).noteTest1(judge(results.get("all three together").days).word === "MAKES MONEY");
  status = text;
  for (const l of text.split("\n")) console.log(l);
  server.close();
  setTimeout(() => process.exit(0), 1500);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  main().catch(err => { console.error("TEST 1 FAILED TO RUN:", err.message); process.exit(1); });
}
