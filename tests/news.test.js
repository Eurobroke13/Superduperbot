import assert from "node:assert/strict";
import test from "node:test";
import { coinsInTitle, parseOkx, parseRss, refreshNews, SOURCES } from "../bot/news.js";
import { fetchAllContracts } from "../bot/market-data.js";

const HOUR = 3600000;
const NOW = Date.UTC(2026, 11, 23, 12);
const COINS = ["BTC", "ETH", "LINK", "ONE", "GAS", "SUI", "CETUS", "RSS3", "NOT", "ARB"];
const known = new Set(COINS);
const rss = (...items) => `<?xml version="1.0"?><rss><channel><title>Hack news</title>${items.map(([t, h]) =>
  `<item><title><![CDATA[${t}]]></title><pubDate>${new Date(NOW - h * HOUR).toUTCString()}</pubDate></item>`).join("")}</channel></rss>`;
const okx = (...titles) => ({ code: "0", data: [{ totalPage: "1", details: titles.map(title => ({ annType: "announcements-delistings", title, pTime: String(NOW - 48 * HOUR), url: "x" })) }] });
const net = (byName) => async (url) => {
  const v = byName[SOURCES.find(s => s.url === url).name];
  if (v === undefined) return { ok: false, status: 403 };
  return { ok: true, json: async () => v, text: async () => v };
};
async function quiet(fn) {
  const lines = [], log = console.log;
  console.log = (...a) => lines.push(a.join(" "));
  try { await fn(); } finally { console.log = log; }
  return lines.join("\n");
}

test("parses RSS with and without CDATA, and refuses an OKX error answer", () => {
  const items = parseRss(`<item><title>A &amp; B&#8217;s</title><pubDate>Wed, 23 Dec 2026 10:00:00 +0000</pubDate></item><item><title>no date</title></item>`);
  assert.deepEqual(items, [{ title: "A & B’s", time: NOW - 2 * HOUR }]);
  assert.throws(() => parseOkx({ code: "50011", msg: "Too many requests" }));
});

test("finds coins by ticker or name without tripping over ordinary words", () => {
  const f = (t, n) => coinsInTitle(t, known, n).sort();
  assert.deepEqual(f("Sui DEX Cetus (CETUS) exploited for $223M"), ["CETUS", "SUI"]);
  assert.deepEqual(f("One exchange did not pay gas fees after hack"), []);
  assert.deepEqual(f("Harmony (ONE) bridge hacked"), ["ONE"]);
  assert.deepEqual(f("Hacker moves stolen ETH and Bitcoin (BTC)"), [], "majors are never blocked");
  assert.deepEqual(f("OKX to delist RSS3, ARB and ONE spot trading pairs", true), ["ARB", "ONE", "RSS3"]);
});

test("blocks for a day after bad news, a week after a delisting, then lets go", async () => {
  const state = {};
  const _fetch = net({ CoinDesk: rss(["Chainlink oracle exploited", 2], ["Arbitrum launches upgrade", 1], ["Sui network halts trading", 30]), OKX: okx("OKX to delist RSS3 perpetual") });
  const log = await quiet(() => refreshNews(state, COINS, { _fetch, now: NOW }));
  assert.deepEqual(state.newsBlocked.sort(), ["LINK", "RSS3"]);
  assert.match(log, /Chainlink oracle exploited/);
  assert.match(log, /CoinDesk: 3 ok \| Cointelegraph: FAILED HTTP 403/);
  await quiet(() => refreshNews(state, COINS, { _fetch: net({}), now: NOW + 10 * HOUR }));
  assert.deepEqual(state.newsBlocked.sort(), ["LINK", "RSS3"], "dead sources keep existing blocks");
  await quiet(() => refreshNews(state, COINS, { _fetch: net({}), now: NOW + 23 * HOUR }));
  assert.deepEqual(state.newsBlocked, ["RSS3"]);
});

test("one Telegram alert when every source is dead for 12 hours, and it never throws", async () => {
  const state = {}, sent = [];
  const run = (h, _fetch) => quiet(() => refreshNews(state, COINS, { _fetch, now: NOW + h * HOUR, sendTelegram: async (m) => { sent.push(m); return true; } }));
  const dead = async () => { throw new Error("down"); };
  for (const h of [0, 6, 12, 13, 20]) await run(h, dead);
  assert.equal(sent.length, 1);
  await run(21, net({ Decrypt: rss(["Quiet day", 0]) }));
  await run(34, dead);
  assert.equal(sent.length, 2, "armed again after a recovery");
});

test("off-switch clears blocks", async () => {
  process.env.NEWS_FILTER = "false";
  try {
    const state = { newsBlocks: { SUI: { until: NOW * 2 } }, newsBlocked: ["SUI"] };
    await refreshNews(state, COINS, { _fetch: () => assert.fail("must not fetch"), now: NOW });
    assert.deepEqual(state.newsBlocked, []);
  } finally { delete process.env.NEWS_FILTER; }
});

test("contracts with an announced end date are not traded", async () => {
  const real = globalThis.fetch;
  const c = (instId, expTime) => ({ instId, expTime, state: "live", settleCcy: "USDT", ctType: "linear" });
  globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({ code: "0", data: [c("A-USDT-SWAP", ""), c("B-USDT-SWAP", "1798800000000")] }) });
  try { await quiet(async () => assert.deepEqual(await fetchAllContracts(), ["A-USDT-SWAP"])); } finally { globalThis.fetch = real; }
});
