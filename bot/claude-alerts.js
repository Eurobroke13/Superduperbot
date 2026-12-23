// =============================================================================
// Telegram alerts for "the bot cannot get approvals from Claude".
//
// Every entry needs a Claude verdict (REQUIRE_CLAUDE_APPROVAL), so a dead API
// account means zero trades. On 2026-12-22 the Anthropic credit ran out and the
// bot sat idle all night: the only trace was an error line in the logs.
//
// State lives in state.claudeAlert (saved with the bot state), so restarts and
// the separate runner process do not repeat the message.
// =============================================================================
import { sendTelegram } from "./telegram.js";

const REMIND_MS = 12 * 60 * 60 * 1000;
const TRANSIENT_FAILURES_BEFORE_ALERT = 3;

/** Permanent problems need the owner; everything else may fix itself. */
export function classifyClaudeError(message = "") {
  if (/credit balance is too low/i.test(message)) return "credit";
  if (/CLAUDE_LIMIT_FALLBACK/.test(message)) return "spend-limit";
  if (/^Claude (401|403):/.test(message)) return "key";
  return "transient";
}

const TEXT = {
  credit:
    "The Anthropic API account is out of credit.\n" +
    "Fix: console.anthropic.com → Billing → buy credits. No restart needed.",
  "spend-limit":
    "The spending limit set on your Anthropic account has been reached.\n" +
    "Fix: console.anthropic.com → Limits → raise it, or wait for it to reset.",
  key:
    "Anthropic refused the API key.\n" +
    "Fix: check ANTHROPIC_API_KEY in Railway.",
  transient:
    "Claude has failed several times in a row. It may recover by itself.\n" +
    "If this keeps coming, check status.anthropic.com and the Railway logs."
};

export async function noteClaudeFailure(state, env, err, { send = sendTelegram, now = Date.now() } = {}) {
  const kind = classifyClaudeError(err?.message);
  const prev = state.claudeAlert || {};
  const alert = state.claudeAlert = {
    kind,
    failures: (prev.failures || 0) + 1,
    since: prev.since || new Date(now).toISOString(),
    alertedKind: prev.alertedKind || null,
    alertedAt: prev.alertedAt || null
  };

  if (kind === "transient" && alert.failures < TRANSIENT_FAILURES_BEFORE_ALERT) return;
  // Remind every 12h, but say so at once if the cause changes to a permanent one.
  const recently = alert.alertedAt && now - new Date(alert.alertedAt).getTime() < REMIND_MS;
  if (recently && (alert.alertedKind === kind || kind === "transient")) return;

  const sent = await send(
    `⚠️ BOT CANNOT OPEN TRADES\n${TEXT[kind]}\n\n` +
    `Failed approval requests so far: ${alert.failures}. Open positions are still being managed.`,
    env
  );
  // Only count it as delivered if Telegram accepted it; otherwise try again next time.
  if (sent) {
    alert.alertedKind = kind;
    alert.alertedAt = new Date(now).toISOString();
  }
}

export async function noteClaudeSuccess(state, env, { send = sendTelegram } = {}) {
  const prev = state.claudeAlert;
  if (!prev) return;
  delete state.claudeAlert;
  if (prev.alertedAt) {
    await send("✅ Claude is answering again. The bot can open trades.", env);
  }
}

/** The bot's own monthly cap (90% of MONTHLY_BUDGET_USD) also stops entries. Once a month. */
export async function noteBudgetReached(state, env, spend, budget, { send = sendTelegram } = {}) {
  const month = state.tokenUsage?.month;
  if (!month || state.claudeBudgetAlertMonth === month) return;
  const sent = await send(
    `⚠️ BOT CANNOT OPEN TRADES\nIt has used $${spend.toFixed(2)} of its own $${budget} monthly Claude budget, ` +
    `so it stops asking for approvals until next month.\nOpen positions are still being managed.`,
    env
  );
  if (sent) state.claudeBudgetAlertMonth = month;
}
