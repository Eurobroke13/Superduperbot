import {
  ATR_SL_MULT,
  DRAWDOWN_LIMIT,
  MAX_POSITION_SHARE,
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

  const leverage = effectiveScore >= 8 ? 6
    : effectiveScore >= 7 ? 5
      : effectiveScore >= 6 ? 4
        : effectiveScore >= 5 ? 3
          : 2;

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

  const tranche1Pct = singleEntry ? 1 : 0.40;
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

  const tranche2Trigger = signal === "long"
    ? price + atrVal * 0.5
    : price - atrVal * 0.5;
  const tranche3Trigger = signal === "long"
    ? price + atrVal * 1.5
    : price - atrVal * 1.5;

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
        tranche1: { pct: tranche1Pct, filled: true, price, size: tranche1Size, notional: tranche1Notional },
        tranche2: { pct: 0.35, filled: false, triggerPrice: tranche2Trigger, size: 0, notional: 0 },
        tranche3: { pct: 0.25, filled: false, triggerPrice: tranche3Trigger, size: 0, notional: 0 }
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
    `🟢 [${symbol}] OPEN ${signal.toUpperCase()} ${singleEntry ? "single entry" : "T1/3"} @$${price.toFixed(6)} | ` +
    (singleEntry
      ? `$${tranche1Notional.toFixed(2)} margin | `
      : `$${tranche1Notional.toFixed(2)} margin (40% of $${totalNotional.toFixed(2)}) | ` +
        `T2@$${tranche2Trigger.toFixed(6)} T3@$${tranche3Trigger.toFixed(6)} | `) +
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

export async function checkTranches(pos, price, state, deps = {}) {
  const { notifyTrade = async () => {} } = deps;
  if (!pos.tranches || pos.singleEntry) return;

  const plan = pos.tranches.plan;

  if (!plan.tranche2.filled) {
    const triggered = pos.direction === "long"
      ? price >= plan.tranche2.triggerPrice
      : price <= plan.tranche2.triggerPrice;

    if (triggered) {
      const t2Notional = plan.totalNotional * plan.tranche2.pct;
      const t2Size = plan.totalSize * plan.tranche2.pct;
      const t2Fee = tradingFee(t2Size, price);

      if (t2Notional + t2Fee <= state.cash) {
        state.cash -= t2Notional + t2Fee;
        pos.entryFees = (pos.entryFees || 0) + t2Fee;
        pos.lastAddAt = new Date().toISOString();
        pos.size += t2Size;
        pos.notional += t2Notional;
        pos.effectiveExposure = pos.notional * pos.leverage;

        plan.tranche2.filled = true;
        plan.tranche2.price = price;
        plan.tranche2.size = t2Size;
        plan.tranche2.notional = t2Notional;
        pos.tranches.filledCount = 2;

        const t1 = plan.tranche1;
        const t2 = plan.tranche2;
        pos.tranches.avgEntryPrice = (t1.price * t1.size + t2.price * t2.size) / (t1.size + t2.size);
        pos.entryPrice = pos.tranches.avgEntryPrice;

        if (pos.direction === "long") {
          pos.sl = Math.max(pos.sl, plan.tranche1.price);
        } else {
          pos.sl = Math.min(pos.sl, plan.tranche1.price);
        }

        console.log(
          `📈 [${pos.symbol}] TRANCHE 2 filled @$${price.toFixed(6)} | ` +
          `+$${t2Notional.toFixed(2)} | Total:$${pos.notional.toFixed(2)} | SL→$${pos.sl.toFixed(6)}`
        );
        pushExecutionEvent(state, {
          type: "tranche-fill",
          symbol: pos.symbol,
          tranche: 2,
          direction: pos.direction,
          fillPrice: roundValue(price),
          addedMargin: roundValue(t2Notional, 2),
          totalMargin: roundValue(pos.notional, 2),
          totalSize: roundValue(pos.size),
          avgEntryPrice: roundValue(pos.entryPrice),
          sl: roundValue(pos.sl),
          cashAfter: roundValue(state.cash, 2)
        });
        await notifyTrade("TRANCHE", {
          symbol: pos.symbol,
          direction: pos.direction,
          tranche: 2,
          price,
          addedMargin: t2Notional,
          totalMargin: pos.notional,
          avgEntryPrice: pos.entryPrice,
          sl: pos.sl
        }, state, deps.env);
      }
    }
  }

  if (plan.tranche2.filled && !plan.tranche3.filled) {
    const triggered = pos.direction === "long"
      ? price >= plan.tranche3.triggerPrice
      : price <= plan.tranche3.triggerPrice;

    if (triggered) {
      const t3Notional = plan.totalNotional * plan.tranche3.pct;
      const t3Size = plan.totalSize * plan.tranche3.pct;
      const t3Fee = tradingFee(t3Size, price);

      if (t3Notional + t3Fee <= state.cash) {
        state.cash -= t3Notional + t3Fee;
        pos.entryFees = (pos.entryFees || 0) + t3Fee;
        pos.lastAddAt = new Date().toISOString();
        pos.size += t3Size;
        pos.notional += t3Notional;
        pos.effectiveExposure = pos.notional * pos.leverage;

        plan.tranche3.filled = true;
        plan.tranche3.price = price;
        plan.tranche3.size = t3Size;
        plan.tranche3.notional = t3Notional;
        pos.tranches.filledCount = 3;

        const sizes = [plan.tranche1, plan.tranche2, plan.tranche3].filter((tranche) => tranche.filled);
        const totalSize = sizes.reduce((sum, tranche) => sum + tranche.size, 0);
        pos.tranches.avgEntryPrice = sizes.reduce((sum, tranche) => sum + tranche.price * tranche.size, 0) / totalSize;
        pos.entryPrice = pos.tranches.avgEntryPrice;

        if (pos.direction === "long") {
          pos.sl = Math.max(pos.sl, plan.tranche1.price + pos.atrVal * 0.3);
        } else {
          pos.sl = Math.min(pos.sl, plan.tranche1.price - pos.atrVal * 0.3);
        }

        console.log(
          `📈 [${pos.symbol}] TRANCHE 3 filled @$${price.toFixed(6)} | ` +
          `FULL POSITION $${pos.notional.toFixed(2)} | SL→$${pos.sl.toFixed(6)}`
        );
        pushExecutionEvent(state, {
          type: "tranche-fill",
          symbol: pos.symbol,
          tranche: 3,
          direction: pos.direction,
          fillPrice: roundValue(price),
          addedMargin: roundValue(t3Notional, 2),
          totalMargin: roundValue(pos.notional, 2),
          totalSize: roundValue(pos.size),
          avgEntryPrice: roundValue(pos.entryPrice),
          sl: roundValue(pos.sl),
          cashAfter: roundValue(state.cash, 2)
        });
        await notifyTrade("TRANCHE", {
          symbol: pos.symbol,
          direction: pos.direction,
          tranche: 3,
          price,
          addedMargin: t3Notional,
          totalMargin: pos.notional,
          avgEntryPrice: pos.entryPrice,
          sl: pos.sl
        }, state, deps.env);
      }
    }
  }
}

export async function checkDCA(pos, price, currentAtr, state, env, deps = {}) {
  const { notifyTrade = async () => {}, _fetchCandles = fetchCandles } = deps;

  if (pos.dcaApplied || pos.singleEntry) return;

  const hoursOpen = (Date.now() - new Date(pos.openedAt).getTime()) / 3600000;
  if (hoursOpen < 4) return;

  const loss = pos.direction === "long"
    ? pos.entryPrice - price
    : price - pos.entryPrice;
  const lossATRs = currentAtr > 0 ? loss / currentAtr : 0;
  if (lossATRs < 0.7 || lossATRs > 2.5) return;

  const currVal = portfolioValue(state);
  if (state.peakValue && (state.peakValue - currVal) / state.peakValue > 0.08) return;

  try {
    const candles = await _fetchCandles(pos.symbol, "1h", 100);
    if (!candles || candles.length < 50) return;

    const closes = candles.map((c) => c.close);
    const highs = candles.map((c) => c.high);
    const lows = candles.map((c) => c.low);
    const volumes = candles.map((c) => c.volume);
    const n = closes.length;

    const rsiArr = rsiSeries(closes, 14);
    const rsiVal = rsiArr[n - 1];
    const vwapVal = vwap(highs, lows, closes, volumes, 24);
    const ichi = ichimoku(highs, lows, closes);
    const macdR = macd(closes);

    // Deeper drawdowns are riskier to average into, so demand more proof the
    // thesis is still intact: 4 of 5 normally, 5 of 5 once we're >2 ATR underwater.
    const needed = lossATRs > 2.0 ? 5 : 4;

    let confirmations = 0;
    const trendAgainst = pos.direction === "long"
      ? (macdR.histogram < 0 && price < vwapVal)   // momentum AND value both bearish
      : (macdR.histogram > 0 && price > vwapVal);   // momentum AND value both bullish

    if (pos.direction === "long") {
      if (rsiVal < 40) confirmations++;
      if (price > vwapVal) confirmations++;
      if (ichi.tkCross > 0) confirmations++;
      if (macdR.histogram > 0) confirmations++;
      if (price > ichi.senkouA) confirmations++;
    } else {
      if (rsiVal > 60) confirmations++;
      if (price < vwapVal) confirmations++;
      if (ichi.tkCross < 0) confirmations++;
      if (macdR.histogram < 0) confirmations++;
      if (price < ichi.senkouA) confirmations++;
    }

    // Hard veto: never average into a position when both core trend reads
    // (MACD momentum + VWAP value) point against it, regardless of oscillators.
    if (trendAgainst) {
      console.log(`[DCA ${pos.symbol}] Vetoed: core trend (MACD+VWAP) against position. No DCA.`);
      return;
    }

    if (confirmations < needed) {
      console.log(`[DCA ${pos.symbol}] Signal invalidated (${confirmations}/${needed} confirmations, loss ${lossATRs.toFixed(1)} ATR). No DCA.`);
      return;
    }

    const dcaPct = 0.50;
    const oldSize = pos.size;
    const dcaSize = oldSize * dcaPct;
    const dcaNotional = pos.notional * dcaPct;

    const dcaFee = tradingFee(dcaSize, price);

    if (dcaNotional + dcaFee > state.cash) {
      console.log(`[DCA ${pos.symbol}] Insufficient cash.`);
      return;
    }

    pos.entryPrice = (pos.entryPrice * oldSize + price * dcaSize) / (oldSize + dcaSize);

    state.cash -= dcaNotional + dcaFee;
    pos.entryFees = (pos.entryFees || 0) + dcaFee;
    pos.notional += dcaNotional;
    pos.size += dcaSize;
    pos.effectiveExposure = pos.notional * pos.leverage;

    const newSlDist = currentAtr * ATR_SL_MULT;
    if (pos.direction === "long") {
      const slFromEntry = pos.entryPrice - newSlDist;
      const slFromDca   = price - currentAtr;  // floor: 1 ATR below DCA price
      pos.sl = Math.min(slFromEntry, slFromDca);
    } else {
      const slFromEntry = pos.entryPrice + newSlDist;
      const slFromDca   = price + currentAtr;  // ceiling: 1 ATR above DCA price
      pos.sl = Math.max(slFromEntry, slFromDca);
    }

    if (pos.tpLevels) {
      const entryAtr = pos.atrVal || currentAtr;
      if (!pos.tpLevels.tp1.hit) {
        pos.tpLevels.tp1.price = pos.direction === "long"
          ? pos.entryPrice + entryAtr * 2.0
          : pos.entryPrice - entryAtr * 2.0;
      }
      if (!pos.tpLevels.tp2.hit) {
        pos.tpLevels.tp2.price = pos.direction === "long"
          ? pos.entryPrice + entryAtr * 3.5
          : pos.entryPrice - entryAtr * 3.5;
      }
    }

    pos.dcaApplied = true;
    pos.dcaPrice = price;
    pos.dcaDate = new Date().toISOString();

    console.log(
      `📉 [${pos.symbol}] DCA +50% @$${price.toFixed(6)} | ` +
      `New avg:$${pos.entryPrice.toFixed(6)} | New SL:$${pos.sl.toFixed(6)} | Margin:$${pos.notional.toFixed(2)}`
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
      confirmations,
      cashAfter: roundValue(state.cash, 2)
    });

    await notifyTrade("DCA", {
      symbol: pos.symbol,
      direction: pos.direction,
      price,
      entryPrice: pos.entryPrice,
      notional: pos.notional
    }, state, env);
  } catch (err) {
    console.error(`[DCA ${pos.symbol}]`, err.message);
  }
}
