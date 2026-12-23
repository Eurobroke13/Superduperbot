import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import zlib from "node:zlib";
import { FEATURES, STEP, addFunding, addMetrics, addMinutes, buildPanel, featuresAt, flowReport, judge, load, ranks, runAll, simulate, solve, unzip, walkForward } from "../flow-research.js";
import { storedHistory } from "../research.js";
import { openStore } from "../research-store.js";

const HOUR = 3600000, DAY = 24 * HOUR;
const near = (a, b, eps = 1e-9) => assert.ok(Math.abs(a - b) < eps, `${a} !== ${b}`);
const empty = () => ({ hours: new Map(), funding: [], metrics: new Map() });
const temp = () => fs.mkdtempSync(path.join(os.tmpdir(), "store-"));

/** A minimal real zip: local header, data, central directory, end record. */
function zip(text) {
  const raw = Buffer.from(text), body = zlib.deflateRawSync(raw), name = Buffer.from("a.csv");
  const local = Buffer.alloc(30); local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(8, 8); local.writeUInt16LE(name.length, 26);
  const dir = Buffer.alloc(46); dir.writeUInt32LE(0x02014b50, 0); dir.writeUInt16LE(8, 10); dir.writeUInt32LE(body.length, 20); dir.writeUInt32LE(raw.length, 24); dir.writeUInt16LE(name.length, 28);
  const end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(1, 10); end.writeUInt32LE(46 + name.length, 12); end.writeUInt32LE(30 + name.length + body.length, 16);
  return Buffer.concat([local, name, body, dir, name, end]);
}

test("zip and the three Binance file formats are read correctly", () => {
  assert.equal(unzip(zip("hello\nworld")), "hello\nworld");
  const T = Date.parse("2025-03-01T00:00:00Z"), c = empty();
  const row = (min, open, close, value, buy) => [T + min * 60000, open, open, open, close, 1, 0, value, 1, 1, buy, 0].join(",");
  addMinutes(["open_time,open,high,low,close,volume,close_time,quote_volume,count,taker_buy_volume,taker_buy_quote_volume,ignore",
    row(0, 10, 11, 100, 80), row(5, 12, 13, 200, 100), row(15, 14, 15, 50, 10)].join("\n"), c);
  assert.deepEqual([...c.hours.get(T / HOUR)], [12, 15, 350, 190, 150, 90]);
  addFunding(`calc_time,funding_interval_hours,last_funding_rate\n${T + 3},4,0.0002\n`, c);
  assert.deepEqual(c.funding, [{ t: T, rate: 0.0002, per8h: 0.0004 }]);
  addMetrics("create_time,symbol,sum_open_interest,sum_open_interest_value,count_toptrader_long_short_ratio,sum_toptrader_long_short_ratio,count_long_short_ratio,sum_taker_long_short_vol_ratio\n" +
    "2025-03-01 00:50:00,X,7,1,1,2,3,1\n2025-03-01 00:55:00,X,8,1,1,2,3,1\n2025-03-01 01:00:00,X,9,1,1,2,3,1\n", c);
  assert.equal(c.metrics.get(T / HOUR + 1)[0], 8, "a reading taken on the hour is not yet known on the hour");
  assert.equal(c.metrics.get(T / HOUR + 2)[0], 9);
});

test("ranks share ties and leave missing values neutral; the solver solves", () => {
  assert.deepEqual(ranks([3, 1, NaN, 2]), [0.5, -0.5, 0, 0]);
  assert.deepEqual(ranks([1, 1, 1]), [0, 0, 0]);
  const [x, y] = solve([[2, 1], [1, 3]], [5, 10]);
  near(x, 1); near(y, 3);
});

function lcg(seed) { return () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32); }
/** 30 coins. With `edge`, buying pressure today moves the price over the same day. */
function market({ edge = 0, days = 330, seed = 1 } = {}) {
  const rand = lcg(seed), T0 = Date.parse("2024-06-01T00:00:00Z"), coins = new Map(), members = new Map();
  for (let s = 0; s < 30; s++) {
    const c = empty();
    let p = 100, push = 0;
    for (let h = 0; h < days * 24; h++) {
      if (h % 72 === 0) push = rand() - 0.5;
      const was = p;
      p *= 1 + (rand() - 0.5) * 0.01 + edge * push / 24;
      const flow = 0.5 + push * 0.2 + (rand() - 0.5) * 0.1;
      c.hours.set(T0 / HOUR + h, Float64Array.from([was, p, 1000, 1000 * flow, 100, 100 * flow]));
      if (h % 8 === 0) c.funding.push({ t: T0 + h * HOUR, rate: 0.00005, per8h: 0.00005 });
    }
    coins.set(`C${s}USDT`, c);
  }
  for (let m = 0; m < 14; m++) members.set(new Date(Date.UTC(2024, 5 + m, 1)).toISOString().slice(0, 7), [...coins.keys()]);
  return { coins, members, from: T0 + 8 * DAY, to: T0 + days * DAY, judge: Date.parse("2024-10-01T00:00:00Z") };
}

test("finds a planted edge, and only where it was planted", () => {
  const m = market({ edge: 0.04 });
  const r = runAll(m.coins, m.members, m.from, m.judge, m.to);
  assert.equal(judge(r.get("all three together").days).word, "MAKES MONEY");
  assert.equal(judge(r.get("only who is pushing (flow)").days).word, "MAKES MONEY");
  assert.notEqual(judge(r.get("only funding").days).word, "MAKES MONEY");
  assert.match(flowReport(r, { coins: 30 }), /FINAL ANSWER, TEST 1: PASSED/);
});

test("random prices: nothing passes, and before costs the result is about zero", () => {
  let gross = 0, n = 0;
  for (const seed of [2, 3, 4]) {
    const m = market({ seed });
    const r = runAll(m.coins, m.members, m.from, m.judge, m.to);
    for (const x of r.values()) assert.notEqual(judge(x.days).word, "MAKES MONEY");
    for (const d of r.get("all three together").days) { gross += d.gross; n++; }
    assert.match(flowReport(r, { coins: 30 }), /FINAL ANSWER, TEST 1: FAILED/);
  }
  assert.ok(Math.abs(gross / n) < 0.04, `${gross / n}% a day from nothing`);
});

test("never looks ahead: changing the future does not change past choices", () => {
  const a = market({ edge: 0.02, seed: 5 }), b = market({ edge: 0.02, seed: 5 });
  const cut = Date.parse("2025-01-14T08:00:00Z");
  for (const c of b.coins.values()) for (const [h, r] of c.hours) if (h > cut / HOUR) r.forEach((v, i) => { r[i] = v * (1 + ((h * 7 + i) % 5)); });
  const choose = (m) => walkForward(buildPanel(m.coins, m.members, m.from, m.to), FEATURES, m.judge).targets;
  const x = choose(a), y = choose(b);
  let compared = 0;
  for (const [T, t] of x) if (T <= cut) { assert.deepEqual([...t], [...y.get(T)]); compared++; }
  assert.ok(compared > 200);
  assert.deepEqual(featuresAt(a.coins.get("C0USDT"), cut), featuresAt(b.coins.get("C0USDT"), cut));
});

test("money: long pays funding, short receives it, costs on every change, a dead coin leaves", () => {
  const T = Date.parse("2025-02-03T00:00:00Z"), H = T / HOUR;
  const flat = (hours, p = () => 10) => { const c = empty(); for (let h = 0; h < hours; h++) c.hours.set(H + h, Float64Array.from([p(h), p(h), 1, 1, 1, 1])); return c; };
  const A = flat(72), B = flat(72);
  A.funding.push({ t: T + STEP, rate: 0.001, per8h: 0.001 });
  B.funding.push({ t: T + STEP, rate: 0.001, per8h: 0.001 });
  const targets = new Map([[T, new Map([["A", 0.5], ["B", -0.5]])]]);
  const sum = (days, k) => days.reduce((s, d) => s + d[k], 0);
  let r = simulate(targets, new Map([["A", A], ["B", B]]), T + 72 * HOUR);
  near(sum(r, "funding"), 0); near(sum(r, "gross"), 0);
  near(sum(r, "cost"), 100 * (2 / 3) * 0.0008);
  B.funding = [];
  r = simulate(targets, new Map([["A", A], ["B", B]]), T + 72 * HOUR);
  near(sum(r, "funding"), -100 * (0.5 / 3) * 0.001);
  r = simulate(targets, new Map([["A", flat(5, (h) => (h < 3 ? 10 : 5))], ["B", flat(72)]]), T + 72 * HOUR);
  near(sum(r, "gross"), 100 * (0.5 / 3) * -0.5);
});

test("download: coins chosen from the month before; a second run asks the internet for nothing", async () => {
  let asked = [];
  const get = async (url) => {
    asked.push(url);
    if (url.includes("delimiter=/")) {
      const p = (s) => `<Prefix>data/futures/um/monthly/klines/${s}/</Prefix>`;
      return Buffer.from(url.includes("marker") ? `<IsTruncated>false</IsTruncated>${p("BBBUSDT")}${p("USDCUSDT")}` : `<IsTruncated>true</IsTruncated>${p("AAAUSDT")}${p("AAAUSDT_250328")}`);
    }
    const [, s, m] = url.match(/\/([A-Z]+USDT)-\w+-(\d{4}-\d{2})/), T = Date.parse(`${m}-01T00:00:00Z`);
    if (url.includes("/1d/")) return s === "BBBUSDT" && m === "2025-01" ? null : zip(Array.from({ length: 28 }, (_, i) => [T + i * DAY, 1, 1, 1, 1, 1, 0, 5, 1, 1, 1, 0].join(",")).join("\n"));
    if (url.includes("/1m/")) return zip([T, 1, 1, 1, 1, 1, 0, 5, 1, 1, 3, 0].join(","));
    if (url.includes("fundingRate")) return zip(`${T},8,0.0001`);
    return zip(`${m}-01 00:05:00,${s},1,1,1,0,1,1`);
  };
  const root = temp(), months = ["2025-01", "2025-02", "2025-03"];
  const one = await load(months, { get, store: openStore(root) });
  assert.deepEqual(one.members.get("2025-02"), ["AAAUSDT"]);
  assert.deepEqual(one.members.get("2025-03").sort(), ["AAAUSDT", "BBBUSDT"]);
  assert.equal(one.coins.get("AAAUSDT").hours.size, 3);
  assert.ok(!asked.filter(u => !u.includes("delimiter")).some(u => u.includes("USDCUSDT") || u.includes("_250328")));
  asked = [];
  const two = await load(months, { get, store: openStore(root) });
  assert.equal(asked.length, 0);
  assert.deepEqual(two, one);
});

test("OKX candles: only new ones are asked for; a damaged or missing store means a full download", async () => {
  const bars = (from, to) => Array.from({ length: to - from }, (_, i) => ({ time: (from + i) * HOUR, open: 1, high: 2, low: 0.5, close: from + i, volume: 3 }));
  const root = temp(), asked = [];
  let now = 10;
  const fetcher = async (id, bar, ms, since) => { asked.push(since / HOUR); return bars(since / HOUR, now); };
  const read = (r = root, since = 2) => storedHistory(openStore(r, () => {}), "X", "1H", HOUR, since * HOUR, fetcher);
  assert.equal((await read()).length, 8);
  now = 13;
  assert.deepEqual((await read()).map(c => c.close), [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
  assert.deepEqual(asked, [2, 10]);
  assert.equal((await read(root, 5)).length, 8, "a later start needs no old candles");
  assert.equal((await read(root, 1)).length, 12, "an earlier start downloads again");
  assert.equal(asked.at(-1), 1);
  for (const f of fs.readdirSync(path.join(root, "research-v1"))) fs.writeFileSync(path.join(root, "research-v1", f), "broken");
  await read();
  assert.equal(asked.at(-1), 2);
  await read(null);
  assert.equal(asked.at(-1), 2);
});
