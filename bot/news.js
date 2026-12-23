// =============================================================================
// NEWS GUARD — blocks new trades in a coin for a while after bad news about it.
//
// Protection only: news never opens a trade, never adds score, never calls
// Claude. State (blocks, health) lives in the shared blob, so whichever service
// refreshes the market label also refreshes the news for both.
//
// Replaces CryptoPanic, whose free API was withdrawn in 2026 and had been
// failing without a word. Every source is reported in the log now. None of the
// URLs could be tried from the dev sandbox: check the [NEWS] line after deploy.
// Off-switch: NEWS_FILTER=false (both services).
// =============================================================================
import { API_BASE } from "./config.js";

const HOUR = 3600000;
const BLOCK_MS = 24 * HOUR;
const DELIST_BLOCK_MS = 7 * 24 * HOUR;
const ALERT_AFTER_MS = 12 * HOUR;
const TIMEOUT_MS = 10_000;

export const SOURCES = [
  { name: "OKX", kind: "okx", url: `${API_BASE}/api/v5/support/announcements?annType=announcements-delistings` },
  { name: "CoinDesk", kind: "rss", url: "https://www.coindesk.com/arc/outboundfeeds/rss/?outputType=xml" },
  { name: "Cointelegraph", kind: "rss", url: "https://cointelegraph.com/rss" },
  { name: "TheBlock", kind: "rss", url: "https://www.theblock.co/rss.xml" },
  { name: "Decrypt", kind: "rss", url: "https://decrypt.co/feed" }
];

// In the headlines every day for reasons that say nothing about the coin
// ("hacker moves stolen ETH"), and too liquid for one story to break.
const NEVER_BLOCK = new Set(["BTC", "ETH", "SOL", "XRP", "BNB", "DOGE", "ADA", "TRX", "USDT", "USDC"]);

const NAMES = {
  AAVE: "aave", ALGO: "algorand", APT: "aptos", ARB: "arbitrum", ATOM: "cosmos", AVAX: "avalanche",
  BCH: "bitcoin cash", BONK: "bonk", COMP: "compound finance", CRV: "curve finance", DOT: "polkadot",
  DYDX: "dydx", ENA: "ethena", ETC: "ethereum classic", FIL: "filecoin", FLOKI: "floki", HBAR: "hedera",
  HYPE: "hyperliquid", ICP: "internet computer", INJ: "injective", JUP: "jupiter exchange", LDO: "lido",
  LINK: "chainlink", LTC: "litecoin", ONDO: "ondo", OP: "optimism", PENDLE: "pendle", PEPE: "pepe",
  POL: "polygon", RENDER: "render network", SEI: "sei network", SHIB: "shiba inu", STX: "stacks",
  SUI: "sui", TAO: "bittensor", TIA: "celestia", TON: "toncoin", UNI: "uniswap", WIF: "dogwifhat",
  WLD: "worldcoin", XLM: "stellar", ZEC: "zcash", ZK: "zksync"
};

const BAD = new RegExp("\\b(" + [
  "hack(s|ed)?", "exploit(s|ed)?", "breach(ed)?", "drain(s|ed)", "stolen", "rug ?pull(s|ed)?",
  "delist(s|ed|ing)?", "bankrupt(cy)?", "insolven(t|cy)", "depeg(s|ged)?", "fraud", "indicted",
  "(halts?|halted|suspends?|suspended|freezes?|pauses?|paused) (all )?(withdrawals|trading|deposits|network|chain|bridge)"
].join("|") + ")\\b", "i");

const decode = (s) => s
  .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1").replace(/<[^>]+>/g, "")
  .replace(/&#(\d+);/g, (_, n) => (Number(n) < 0x110000 ? String.fromCodePoint(Number(n)) : " "))
  .replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&")
  .trim();

export function parseRss(xml) {
  return [...String(xml).matchAll(/<item[\s>][\s\S]*?<\/item>/g)].slice(0, 60).map(([item]) => ({
    title: decode(item.match(/<title[^>]*>([\s\S]*?)<\/title>/)?.[1] || ""),
    time: Date.parse(decode(item.match(/<pubDate[^>]*>([\s\S]*?)<\/pubDate>/)?.[1] || ""))
  })).filter(x => x.title && Number.isFinite(x.time));
}

export function parseOkx(json) {
  if (json?.code !== "0") throw new Error(`code ${json?.code}: ${json?.msg || "unexpected answer"}`);
  return (json.data || []).flatMap(p => p.details || []).slice(0, 60)
    .map(d => ({ title: String(d.title || ""), time: Number(d.pTime), delist: true }))
    .filter(x => x.title && Number.isFinite(x.time));
}

const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Coins a headline is about. Tickers that are also ordinary words (ONE, GAS,
 * NOT...) are safe because only UPPER-CASE tickers count: normal headlines need
 * "$ONE" or "(ONE)" for tickers under 4 letters, exchange notices do not.
 */
export function coinsInTitle(title, known, isNotice = false) {
  const found = new Set();
  for (const [, t] of title.matchAll(/(?:\$|\()([A-Z0-9]{2,12})\b/g)) if (known.has(t)) found.add(t);
  for (const [t] of title.matchAll(/\b[A-Z][A-Z0-9]{1,11}\b/g)) {
    if (known.has(t) && (isNotice || t.length >= 4)) found.add(t);
  }
  for (const [coin, name] of Object.entries(NAMES)) {
    if (known.has(coin) && new RegExp(`\\b${escape(name)}\\b`, "i").test(title)) found.add(coin);
  }
  return [...found].filter(c => !NEVER_BLOCK.has(c));
}

async function load(source, _fetch) {
  const res = await _fetch(source.url, {
    headers: { Accept: source.kind === "okx" ? "application/json" : "application/rss+xml, application/xml, text/xml", "User-Agent": "superduperbot-news/1.0" },
    signal: AbortSignal.timeout(TIMEOUT_MS)
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const items = source.kind === "okx" ? parseOkx(await res.json()) : parseRss(await res.text());
  if (!items.length && source.kind === "rss") throw new Error("no headlines in the answer");
  return items;
}

/** Updates state.newsBlocks / newsBlocked. Never throws. */
export async function refreshNews(state, knownCoins, { sendTelegram = async () => {}, env = {}, _fetch = fetch, now = Date.now() } = {}) {
  state.newsBoosted = []; // news never adds score
  if (process.env.NEWS_FILTER === "false") {
    state.newsBlocks = {};
    state.newsBlocked = [];
    return;
  }
  const known = new Set(knownCoins);
  const blocks = state.newsBlocks || (state.newsBlocks = {});
  const results = await Promise.allSettled(SOURCES.map(s => load(s, _fetch)));

  results.forEach((r, i) => {
    if (r.status !== "fulfilled") return;
    for (const item of r.value) {
      if (!item.delist && !BAD.test(item.title)) continue;
      const until = Math.min(item.time, now) + (item.delist ? DELIST_BLOCK_MS : BLOCK_MS);
      if (until <= now) continue;
      for (const coin of coinsInTitle(item.title, known, item.delist)) {
        if ((blocks[coin]?.until || 0) >= until) continue;
        if (!blocks[coin]) console.log(`[NEWS] Blocking new ${coin} trades until ${new Date(until).toISOString().slice(0, 16)}: "${item.title.slice(0, 140)}" (${SOURCES[i].name})`);
        blocks[coin] = { until, title: item.title.slice(0, 200), source: SOURCES[i].name };
      }
    }
  });
  for (const [coin, b] of Object.entries(blocks)) if (!(b.until > now)) delete blocks[coin];
  state.newsBlocked = Object.keys(blocks);

  console.log("[NEWS] " + results.map((r, i) =>
    `${SOURCES[i].name}: ${r.status === "fulfilled" ? `${r.value.length} ok` : `FAILED ${r.reason?.message || r.reason}`}`
  ).join(" | ") + ` | blocked: ${state.newsBlocked.join(",") || "none"}`);

  // Tell the user once when every source has been dead for half a day.
  const health = state.newsHealth || (state.newsHealth = { lastOkAt: now, alerted: false });
  if (results.some(r => r.status === "fulfilled")) {
    health.lastOkAt = now;
    health.alerted = false;
  } else if (!health.alerted && now - health.lastOkAt >= ALERT_AFTER_MS) {
    health.alerted = (await sendTelegram("⚠️ NEWS: no news source has answered for 12 hours. The bot keeps trading, but it cannot see hacks or delistings.", env)) !== false;
  }
}
