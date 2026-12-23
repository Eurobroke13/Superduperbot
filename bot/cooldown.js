// =============================================================================
// POST-TP COOLDOWN — Prevents re-entering a symbol after take-profit
//
// After a TP the move is exhausted — re-entering is chasing the tail end.
// After a stop-loss the thesis may still be valid (decaying limits handle re-entry).
// Flat 4h cooldown, snapped to the next 4h candle close.
//
// State: store `cooldowns: {}` in the bot state (auto-initialized).
// =============================================================================

const COOLDOWN_MS = 4 * 60 * 60 * 1000; // 4 hours
const OVERBOUGHT_SL_COOLDOWN_MS = 6 * 60 * 60 * 1000; // 6 hours
const SNAP_TO_4H = true;

const TP_REASONS = [
  "take-profit-full",
  "take-profit-hit",
  "partial-tp1-2xATR",     // partial TPs also trigger cooldown — move is partially exhausted
  "partial-tp2-3.5xATR",
];

// Only apply cooldown on full TPs, not partials
// (partials mean the position is still open, no re-entry issue)
const FULL_TP_REASONS = [
  "take-profit-full",
  "take-profit-hit",
  "mr-mean-target",
  "mr-far-target",
];

// Closed because the indicators turned (position-check.js): same rest, or the
// 1h score could reopen the trade that the 15m check has just closed.
const CHECK_REASONS = ["indicators-against", "range-broken"];

const OVERBOUGHT_SIGNALS = [
  "trend-vs-overbought",
  "trend-vs-oversold",
];

function next4hBoundary(timestampMs) {
  const date = new Date(timestampMs);
  const hour = date.getUTCHours();
  const next4h = Math.ceil((hour + 1) / 4) * 4;
  const boundary = new Date(date);
  boundary.setUTCHours(next4h >= 24 ? 0 : next4h, 0, 0, 0);
  if (next4h >= 24) boundary.setUTCDate(boundary.getUTCDate() + 1);
  return boundary.getTime();
}

/**
 * Register a trade exit. Applies cooldown on full take-profits and position-check exits.
 * Call immediately after closing any position.
 *
 * @param {object} cooldowns - state.cooldowns (mutated in place)
 * @param {{ symbol: string, reason: string, closedAt: string }} closedTrade
 * @returns {{ applied: boolean, symbol: string, expiresAt: string|null, reason: string|null }}
 */
export function registerExit(cooldowns, closedTrade) {
  const { symbol, reason, closedAt } = closedTrade;

  if (!FULL_TP_REASONS.includes(reason) && !CHECK_REASONS.includes(reason)) {
    return { applied: false, symbol, expiresAt: null, reason: null };
  }

  const closedMs = new Date(closedAt).getTime();
  let expiryMs = closedMs + COOLDOWN_MS;

  if (SNAP_TO_4H) {
    expiryMs = Math.max(expiryMs, next4hBoundary(closedMs));
  }

  const expiresAt = new Date(expiryMs).toISOString();
  cooldowns[symbol] = { expiresAt };

  return {
    applied: true,
    symbol,
    expiresAt,
    reason: `cooldown after ${reason} → expires ${expiresAt}`
  };
}

/**
 * Register a stop-loss exit on an overbought setup.
 * Applies a 6h cooldown to prevent re-entering the same symbol with the same signal conflict.
 * Call from closePosition when reason === 'stop-loss' and the trade had overbought signals.
 *
 * @param {object} cooldowns - state.cooldowns (mutated in place)
 * @param {{ symbol: string, reason: string, closedAt: string, reasons: string[] }} closedTrade
 * @returns {{ applied: boolean, symbol: string, expiresAt: string|null, reason: string|null }}
 */
export function registerOverboughtExit(cooldowns, closedTrade) {
  const { symbol, reason, closedAt, reasons = [] } = closedTrade;

  if (reason !== "stop-loss") {
    return { applied: false, symbol, expiresAt: null, reason: null };
  }

  const hadOverbought = reasons.some(r => OVERBOUGHT_SIGNALS.includes(r));
  if (!hadOverbought) {
    return { applied: false, symbol, expiresAt: null, reason: null };
  }

  // Don't overwrite a longer existing cooldown (e.g. from a TP)
  const existing = cooldowns[symbol];
  if (existing?.expiresAt) {
    const existingMs = new Date(existing.expiresAt).getTime();
    const proposedMs = new Date(closedAt).getTime() + OVERBOUGHT_SL_COOLDOWN_MS;
    if (existingMs > proposedMs) {
      return { applied: false, symbol, expiresAt: existing.expiresAt, reason: "longer-cooldown-exists" };
    }
  }

  const closedMs = new Date(closedAt).getTime();
  let expiryMs = closedMs + OVERBOUGHT_SL_COOLDOWN_MS;
  if (SNAP_TO_4H) {
    expiryMs = Math.max(expiryMs, next4hBoundary(closedMs));
  }

  const expiresAt = new Date(expiryMs).toISOString();
  cooldowns[symbol] = { expiresAt, reason: "overbought-sl" };

  return {
    applied: true,
    symbol,
    expiresAt,
    reason: `overbought-SL cooldown 6h → expires ${expiresAt}`
  };
}

/**
 * Check if a symbol is on cooldown.
 * Call in candidate filter BEFORE scoring.
 *
 * @param {object} cooldowns - state.cooldowns
 * @param {string} symbol
 * @param {Date|string} [now]
 * @returns {{ onCooldown: boolean, expiresAt: string|null, reason: string|null }}
 */
export function isOnCooldown(cooldowns, symbol, now = new Date()) {
  const entry = cooldowns?.[symbol];
  if (!entry?.expiresAt) return { onCooldown: false, expiresAt: null, reason: null };

  const nowMs = new Date(now).getTime();
  const expiryMs = new Date(entry.expiresAt).getTime();

  if (nowMs >= expiryMs) {
    delete cooldowns[symbol];
    return { onCooldown: false, expiresAt: null, reason: null };
  }

  const minutesLeft = Math.round((expiryMs - nowMs) / 60000);
  return {
    onCooldown: true,
    expiresAt: entry.expiresAt,
    reason: `post-TP cooldown (${minutesLeft}min remaining)`
  };
}

/**
 * Prune all expired cooldowns. Call once per scan cycle.
 */
export function pruneExpired(cooldowns, now = new Date()) {
  if (!cooldowns) return [];
  const nowMs = new Date(now).getTime();
  const cleared = [];
  for (const symbol of Object.keys(cooldowns)) {
    if (cooldowns[symbol]?.expiresAt && nowMs >= new Date(cooldowns[symbol].expiresAt).getTime()) {
      delete cooldowns[symbol];
      cleared.push(symbol);
    }
  }
  return cleared;
}

/**
 * Initialize cooldowns on state if missing.
 */
export function initCooldowns(state) {
  if (!state.cooldowns) state.cooldowns = {};
}
