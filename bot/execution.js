import {
  DRAWDOWN_LIMIT,
  MAX_POSITION_SHARE,
  MAX_LEVERAGE,
  mrFlags,
  RISK_PCT
} from "./config.js";
import {
  computeKellySizing,
  getAdaptiveSetupDecision,
  getApprovalStats,
  getSetupStatsRecent,
  getSymbolRiskDecision,
  MIN_EFF_RECENT_SETUP,
  trackAtrHistory
} from "./stats.js";
import { fetchCandles } from "./market-data.js";
import { tradingFee } from "./friction.js";
import { buildMrPlan } from "./mean-reversion.js";
import { checkMinRR } from "./risk-gates.js";
import { ichimoku, macd, rsiSeries, vwap } from "./indicators.js";

const EXECUTION_LOG_LIMIT = 150;

function roundValue(value, digits = 6) {
  return Number.isFinite(value) ? parseFloat(value.toFixed(digits)) : value;
}

function pushExecutionEvent(state, event) {
  if (!state.executionLog) state.executionLog = [];
  state.executionLog.push({
    timestamp: new Date().toISOString(),
    ...event
  });
  if (state.executionLog.length > EXECUTION_LOG_LIMIT) {
    state.executionLog = state.executionLog.slice(-EXECUTION_LOG_LIMIT);
  }
}

export function portfolioValue(state, livePrices = null) {
  let unrealizedPnl = 0;
  for (const pos of Object.values(state.positions)) {
    const currentPrice = livePrices ? livePrices[pos.symbol] : null;
    if (currentPrice) {
      const rawPnl = pos.direction === "long"
        ? (currentPrice - pos.entryPrice) * pos.size
        : (pos.entryPrice - currentPrice) * pos.size;
      unrealizedPnl += Math.max(rawPnl, -pos.notional);
    }
  }
  const reserved = Object.values(state.positions).reduce((sum, pos) => sum + pos.notional, 0);
  return state.cash + reserved + unrealizedPnl;
}

/** The 15% drawdown halt: no new entries while the account is this far below its peak. */
function checkDrawdownHalt(state, livePrices, env, sendTelegram) {
  const currVal = portfolioValue(state, livePrices);
  if (!state.peakValue || currVal > state.peakValue) state.peakValue = currVal;
  const drawdown = (state.peakValue - currVal) / state.peakValue;
  state.drawdown = drawdown;
  if (drawdown >= DRAWDOWN_LIMIT) {
    if (!state.circuitBreakerActive) {
      state.circuitBreakerActive = true;
      console.warn(`[CIRCUIT] DD ${(drawdown * 100).toFixed(1)}% — halting entries`);
      sendTelegram(
        `⚠️ CIRCUIT BREAKER ACTIVE\nDrawdown: ${(drawdown * 100).toFixed(1)}%\nNo new entries until portfolio recovers.`,
        env
      ).catch(() => {});
    }
    return { currVal, drawdown, refusal: {
      opened: false,
      reason: "circuit-breaker",
      details: {
        drawdown: roundValue(drawdown, 4),
        portfolioValue: roundValue(currVal, 2)
      }
    } };
  }
  state.circuitBreakerActive = false;
  return { refusal: null, currVal, drawdown };
}

/**
 * Would openPositionGradual refuse this trade whatever Claude says? Asked BEFORE
 * Claude, so no tokens are spent on it: on 1-2 Sept 48 of 63
 * approval calls were made while the drawdown halt was on.
 */
export function certainRefusal(candidate, state, livePrices, env, sendTelegram = async () => {}) {
  const { refusal } = checkDrawdownHalt(state, livePrices, env, sendTelegram);
  if (refusal) return refusal.reason;
  if (!getAdaptiveSetupDecision(state, candidate.setupType || "unknown").allow) return "setup-blocked";
  if (!getSymbolRiskDecision(state, candidate.symbol).allow) return "symbol-blocked";
  return null;
}

/**
 * @param {import("./types.js").ScoredCandidate} candidate
 */
export function openPositionGradual(candidate, state, livePrices = null, env = null, deps = {}) {
  const { sendTelegram = () => Promise.resolve() } = deps;
  const {
    symbol,
    signal,
    price,
    sl,
    tp,
    atrVal,
    riskReward,
    score,
    reasons,
    setupType = "unknown",
    approvalType = "auto"
  } = candidate;
  const effectiveScore = candidate.adjustedScore ?? score;

  const { refusal, currVal, drawdown } = checkDrawdownHalt(state, livePrices, env, sendTelegram);
  if (refusal) return refusal;

  const leverage = Math.min(MAX_LEVERAGE, effectiveScore >= 6 ? 4 : effectiveScore >= 5 ? 3 : 2);

  const setupDecision = getAdaptiveSetupDecision(state, setupType);
  if (!setupDecision.allow) {
    console.log(`[${symbol}] Skipped: setup blocked (${setupType}) ${setupDecision.reason}`);
    return {
      opened: false,
      reason: "setup-blocked",
      details: {
        setupType,
        setupDecision: setupDecision.reason
      }
    };
  }

  const symbolDecision = getSymbolRiskDecision(state, symbol);
  if (!symbolDecision.allow) {
    console.log(`[${symbol}] Skipped: ${symbolDecision.reason}`);
    return {
      opened: false,
      reason: "symbol-blocked",
      details: {
        symbolDecision: symbolDecision.reason
      }
    };
  }

  let sizeMultiplier = setupDecision.sizeMult;
  console.log(
    `[${symbol}] Setup decision (${setupType}) -> allow=${setupDecision.allow} ` +
    `sizeMult=${setupDecision.sizeMult.toFixed(2)} ${setupDecision.reason}`
  );
  if (symbolDecision.sizeMult !== 1.0) {
    console.log(
      `[${symbol}] Symbol decision -> sizeMult=${symbolDecision.sizeMult.toFixed(2)} ${symbolDecision.reason}`
    );
  }
  sizeMultiplier *= symbolDecision.sizeMult;

  if (setupType === "breakout") sizeMultiplier *= 1.15;
  else if (setupType === "liquidity-trap") sizeMultiplier *= 1.0;
  else if (setupType === "mean-reversion") {
    // positionSizeMultiplier from the MR gate (e.g. 0.50 for unconfirmed entries) takes
    // precedence over the flat 0.85 default — it's already calibrated per confirmation quality.
    const mrMult = candidate.positionSizeMultiplier;
    sizeMultiplier *= (mrMult != null && mrMult > 0) ? mrMult : 0.70;
  }

  // Recalibration confluence override (rule (b) enforced in code over a Claude
  // rejection) opens at reduced size — bounded risk while fresh data accrues.
  if (candidate.overrideSizeMult != null && candidate.overrideSizeMult > 0) {
    sizeMultiplier *= candidate.overrideSizeMult;
  }

  if (drawdown > 0.10) sizeMultiplier *= 0.7;

  // Volatility-targeted sizing. The base (size = riskAmount / slDist, below)
  // already risks a constant fraction of equity at the ATR-based stop, so
  // tight-vol coins get more size and wild coins less — dollar risk per trade is
  // equalized (textbook risk-parity, no history-fitting). We deliberately do NOT
  // multiply by getSetupRiskMultiplier / getApprovalRiskMultiplier anymore: both
  // read the full 500-trade window (poisoned pre-pivot contamination) and only
  // distorted the clean vol target. Conviction is now expressed solely through
  // de-poisoned, recency-weighted dials — the effN-gated Kelly and setup decision
  // — plus structural risk cuts (drawdown, MR confirmation quality).
  const setupStats = getSetupStatsRecent(state.trades || [], setupType);
  const atrHistory = state.atrHistory?.[symbol] || [];
  const kellySizing = (setupStats && setupStats.effN >= MIN_EFF_RECENT_SETUP)
    ? computeKellySizing(setupStats, atrVal, atrHistory)
    : { mult: 1.0, reason: "kelly:thin-recent" };
  if (kellySizing.mult !== 1.0) {
    console.log(`[${symbol}] Kelly sizing: ${kellySizing.reason}`);
  }

  const combinedRiskMult = sizeMultiplier * kellySizing.mult;
  const adjustedRiskPct = Math.max(
    0.01,
    Math.min(RISK_PCT * combinedRiskMult, 0.05)
  );

  const approvalStats = getApprovalStats(state.trades, approvalType);
  if (approvalStats && approvalStats.count >= 20) {
    console.log(
      `[${symbol}] approval=${approvalType} n=${approvalStats.count} ` +
      `EV=${approvalStats.expectancy.toFixed(2)}`
    );
  }

  const riskAmount = currVal * adjustedRiskPct;
  const slDist = Math.abs(price - sl);
  if (slDist === 0) {
    return {
      opened: false,
      reason: "invalid-stop-distance",
      details: {
        price: roundValue(price),
        sl: roundValue(sl)
      }
    };
  }

  const isMR = setupType === "mean-reversion";
  const singleEntry = isMR && mrFlags.singleEntry;
  const mrPlan = isMR && mrFlags.meanTp ? buildMrPlan(candidate, candidate.mrRange || null) : null;
  if (isMR && mrFlags.meanTp) {
    // Price moves between scoring and entry. Re-check at the real entry price:
    // the mean must still be ahead of us and worth the risk.
    const rr = mrPlan ? Math.abs(tp - price) / slDist : 0;
    if (!checkMinRR({ ...candidate, riskReward: rr }).allowed) {
      console.log(`[${symbol}] Skipped: mean target too close at entry price (R:R ${rr.toFixed(2)})`);
      return { opened: false, reason: "mr-target-too-close", details: { riskReward: roundValue(rr, 2) } };
    }
  }

  let totalSize = riskAmount / slDist;
  let totalNotional = totalSize * price;
  // The 10%-of-equity cap is hit on practically every trade, which silently
  // erased every "half size" instruction above it. A single-entry MR trade goes
  // in all at once, so its size cuts must be applied to the cap itself. The same
  // goes for an explicit half-size order (learning phase, confluence override).
  const capMult = singleEntry ? combinedRiskMult : candidate.overrideSizeMult > 0 ? candidate.overrideSizeMult : 1;
  const maxNotional = currVal * MAX_POSITION_SHARE * Math.min(1, capMult);
  if (totalNotional > maxNotional) {
    totalNotional = maxNotional;
    totalSize = totalNotional / price;
  }

  // Two thirds now; the last third is kept for ONE cheaper buy if the trade first
  // goes the wrong way (checkDCA). Nothing is ever added to a winning trade.
  const tranche1Pct = singleEntry ? 1 : FIRST_ENTRY_SHARE;
  const tranche1Notional = totalNotional * tranche1Pct;
  const tranche1Size = totalSize * tranche1Pct * leverage;

  const entryLiquidity = /limit$/.test(candidate.entryType || "") ? "maker" : "taker";
  const entryFee = tradingFee(tranche1Size, price, entryLiquidity);

  if (tranche1Notional + entryFee > state.cash) {
    console.log(`[${symbol}] Cash too low ($${state.cash.toFixed(2)} < $${(tranche1Notional + entryFee).toFixed(2)})`);
    return {
      opened: false,
      reason: "cash-too-low",
      details: {
        cash: roundValue(state.cash, 2),
        needed: roundValue(tranche1Notional + entryFee, 2)
      }
    };
  }

  const liqPrice = signal === "long"
    ? price * (1 - 1 / leverage + 0.005)
    : price * (1 + 1 / leverage - 0.005);

  state.cash -= tranche1Notional + entryFee;

  state.positions[symbol] = {
    symbol,
    direction: signal,
    entryPrice: price,
    size: tranche1Size,
    notional: tranche1Notional,
    effectiveExposure: tranche1Notional * leverage,
    leverage,
    sl,
    tp: mrPlan?.farTarget ?? tp,
    atrVal,
    riskReward,
    entryFees: entryFee,      // entry-side fees not yet charged to a closed trade
    entryLiquidity,
    singleEntry,
    ...(mrPlan ? { mrPlan } : {}),
    score: effectiveScore,
    rawScore: candidate.rawScore ?? score,
    adjustedScore: candidate.adjustedScore ?? null,
    reasons: [...(reasons || [])],
    setupType,
    approvalType,
    signalSet: [...new Set((reasons || []).slice().sort())],
    lunarSentiment: candidate.lunarSentiment ?? null,
    lunarGalaxyScore: candidate.lunarGalaxyScore ?? null,
    liquidationPrice: liqPrice,
    maxFavorable: price,
    mfePrice: price,
    maePrice: price,
    forceClose: false,
    openedAt: new Date().toISOString(),
    tranches: {
      plan: {
        totalSize: totalSize * leverage,
        totalNotional,
        tranche1: { pct: tranche1Pct, filled: true, price, size: tranche1Size, notional: tranche1Notional }
      },
      filledCount: 1,
      avgEntryPrice: price
    },
    tpLevels: {
      tp1: {
        atrMult: 2.0,
        pct: 0.30,
        hit: false,
        price: signal === "long" ? price + atrVal * 2.0 : price - atrVal * 2.0
      },
      tp2: {
        atrMult: 3.5,
        pct: 0.30,
        hit: false,
        price: signal === "long" ? price + atrVal * 3.5 : price - atrVal * 3.5
      },
      tp3: {
        pct: 0.40,
        hit: false
      }
    },
    dcaApplied: false
  };

  console.log(
    `🟢 [${symbol}] OPEN ${signal.toUpperCase()} ${singleEntry ? "single entry " : ""}@$${price.toFixed(6)} | ` +
    (singleEntry
      ? `$${tranche1Notional.toFixed(2)} margin | `
      : `$${tranche1Notional.toFixed(2)} margin, $${(totalNotional - tranche1Notional).toFixed(2)} kept for a cheaper buy | `) +
    (mrPlan ? `Mean@$${mrPlan.meanTarget.toFixed(6)} Far@${mrPlan.farTarget === null ? "none" : `$${mrPlan.farTarget.toFixed(6)}`} | ` : "") +
    `Fee:$${entryFee.toFixed(2)} (${entryLiquidity}) | ` +
    `Score:${effectiveScore} [${(reasons || []).join(",")}]`
  );
  pushExecutionEvent(state, {
    type: "open",
    symbol,
    direction: signal,
    setupType,
    approvalType,
    requestedEntryPrice: roundValue(price),
    filledEntryPrice: roundValue(price),
    initialMargin: roundValue(tranche1Notional, 2),
    entryFee: roundValue(entryFee, 4),
    entryLiquidity,
    plannedTotalMargin: roundValue(totalNotional, 2),
    requestedSize: roundValue(totalSize * leverage),
    filledSize: roundValue(tranche1Size),
    leverage,
    sl: roundValue(sl),
    tp: roundValue(tp),
    atrVal: roundValue(atrVal),
    score: roundValue(effectiveScore, 3),
    rawScore: roundValue(candidate.rawScore ?? score, 3),
    adjustedScore: candidate.adjustedScore == null ? null : roundValue(candidate.adjustedScore, 3),
    riskAmount: roundValue(riskAmount, 2),
    adjustedRiskPct: roundValue(adjustedRiskPct, 4),
    setupDecision: setupDecision.reason,
    symbolDecision: symbolDecision.reason,
    reasons: [...(reasons || [])],
    cashAfter: roundValue(state.cash, 2)
  });
  trackAtrHistory(state, symbol, atrVal);

  return {
    opened: true,
    reason: "opened",
    details: {
      leverage,
      initialMargin: roundValue(tranche1Notional, 2),
      plannedTotalMargin: roundValue(totalNotional, 2),
      adjustedRiskPct: roundValue(adjustedRiskPct, 4),
      kellySizing: kellySizing.reason
    }
  };
}

export const FIRST_ENTRY_SHARE = 2 / 3;
// How far price must have gone against the trade, in the 1h ATR it was opened
// with. The stop sits at 2, so this leaves the cheaper buy room to work.
const DCA_FROM_ATR = 0.8;
const DCA_TO_ATR = 1.5;

/**
 * Is a losing trade worth a second, cheaper buy? Pure; shared with research.js.
 * No when momentum (MACD) and value (24h VWAP) both point against it: then it is
 * a wrong trade, not a better price. Otherwise 3 of 5 readings must support it.
 */
export function averageDownCheck(direction, candles1h, price) {
  if (!candles1h || candles1h.length < 60) return { ok: false, reason: "no-data", confirmations: 0 };
  const long = direction === "long";
  const closes = candles1h.map((c) => c.close);
  const highs = candles1h.map((c) => c.high);
  const lows = candles1h.map((c) => c.low);
  const value = vwap(highs, lows, closes, candles1h.map((c) => c.volume), 24);
  const momentum = macd(closes).histogram;
  if (long ? momentum < 0 && price < value : momentum > 0 && price > value) {
    return { ok: false, reason: "momentum and value are against it", confirmations: 0 };
  }
  const rsi = rsiSeries(closes, 14).at(-1);
  const ichi = ichimoku(highs, lows, closes);
  const confirmations = (long
    ? [rsi < 40, price > value, ichi.tkCross > 0, momentum > 0, price > ichi.senkouA]
    : [rsi > 60, price < value, ichi.tkCross < 0, momentum < 0, price < ichi.senkouA]
  ).filter(Boolean).length;
  return { ok: confirmations >= 3, reason: `${confirmations} of 5 readings support it`, confirmations };
}

export const inDcaZone = (lossAtrs) => lossAtrs >= DCA_FROM_ATR && lossAtrs <= DCA_TO_ATR;

/**
 * One cheaper buy, at most, never above the size planned at entry. The stop does
 * NOT move away: a losing trade gets a better average, not more room to lose.
 */
export async function checkDCA(pos, price, state, env, deps = {}) {
  const { notifyTrade = async () => {}, _fetchCandles = fetchCandles } = deps;
  if (pos.dcaApplied || pos.singleEntry || pos.tpLevels?.tp1?.hit) return;

  const planned = pos.tranches?.plan?.totalNotional || 0;
  const dcaNotional = Math.min(pos.notional * 0.5, planned - pos.notional);
  if (!(dcaNotional > planned * 0.05)) return;
  if ((Date.now() - new Date(pos.openedAt).getTime()) / 3600000 < 1) return;

  const long = pos.direction === "long";
  const loss = long ? pos.entryPrice - price : price - pos.entryPrice;
  if (!(pos.atrVal > 0) || !inDcaZone(loss / pos.atrVal)) return;

  const currVal = portfolioValue(state, deps.livePrices);
  if (state.peakValue && (state.peakValue - currVal) / state.peakValue > 0.08) return;

  try {
    const verdict = averageDownCheck(pos.direction, await _fetchCandles(pos.symbol, "1h", 100), price);
    const depth = (loss / pos.atrVal).toFixed(1);
    if (!verdict.ok) {
      console.log(`[DCA ${pos.symbol}] ${depth} ATR down, not buying more: ${verdict.reason}`);
      return;
    }

    const dcaSize = pos.size * (dcaNotional / pos.notional);
    const dcaFee = tradingFee(dcaSize, price);
    if (dcaNotional + dcaFee > state.cash) {
      console.log(`[DCA ${pos.symbol}] Insufficient cash.`);
      return;
    }

    pos.entryPrice = (pos.entryPrice * pos.size + price * dcaSize) / (pos.size + dcaSize);
    state.cash -= dcaNotional + dcaFee;
    pos.entryFees = (pos.entryFees || 0) + dcaFee;
    pos.notional += dcaNotional;
    pos.size += dcaSize;
    pos.effectiveExposure = pos.notional * pos.leverage;
    pos.lastAddAt = new Date().toISOString();

    // Targets follow the better average price.
    const dir = long ? 1 : -1;
    if (pos.tpLevels) {
      pos.tpLevels.tp1.price = pos.entryPrice + dir * pos.atrVal * 2.0;
      if (!pos.tpLevels.tp2.hit) pos.tpLevels.tp2.price = pos.entryPrice + dir * pos.atrVal * 3.5;
    }

    pos.dcaApplied = true;
    pos.dcaPrice = price;
    pos.dcaDate = pos.lastAddAt;

    console.log(
      `📉 [${pos.symbol}] DCA +$${dcaNotional.toFixed(2)} @$${price.toFixed(6)} (${depth} ATR down, ${verdict.reason}) | ` +
      `New avg:$${pos.entryPrice.toFixed(6)} | SL unchanged:$${pos.sl.toFixed(6)} | Margin:$${pos.notional.toFixed(2)}`
    );
    pushExecutionEvent(state, {
      type: "dca",
      symbol: pos.symbol,
      direction: pos.direction,
      fillPrice: roundValue(price),
      newEntryPrice: roundValue(pos.entryPrice),
      totalMargin: roundValue(pos.notional, 2),
      totalSize: roundValue(pos.size),
      sl: roundValue(pos.sl),
      confirmations: verdict.confirmations,
      cashAfter: roundValue(state.cash, 2)
    });

    await notifyTrade("DCA", {
      symbol: pos.symbol,
      direction: pos.direction,
      price,
      added: dcaNotional,
      entryPrice: pos.entryPrice,
      notional: pos.notional,
      sl: pos.sl
    }, state, env);
  } catch (err) {
    console.error(`[DCA ${pos.symbol}]`, err.message);
  }
}
