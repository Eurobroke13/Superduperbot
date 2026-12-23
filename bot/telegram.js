/** Resolves to true only when Telegram accepted the message. Never throws. */
async function sendTelegram(message, env) {
  if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_CHAT_ID) return false;
  const text = message.length > 4000 ? message.substring(0, 4000) + "\n...(truncated)" : message;
  try {
    const res = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      // Timeout so a stalled Telegram request can't hang the run — the
      // try/catch only helps if the await actually settles.
      signal: AbortSignal.timeout(15_000),
      body: JSON.stringify({ chat_id: env.TELEGRAM_CHAT_ID, text })
    });
    if (!res.ok) console.error("[TG]", await res.text());
    return res.ok;
  } catch (err) {
    console.error("[TG]", err.message);
    return false;
  }
}

function feeNote(details) {
  return Number.isFinite(details.fees) ? ` (after $${details.fees.toFixed(2)} fees)` : "";
}

async function notifyTrade(action, details, state, env) {
  if (!env.TELEGRAM_BOT_TOKEN) return;
  let msg;
  if (action === "OPEN") {
    const dir = (details.signal || details.direction || "").toUpperCase();
    const emoji = dir === "LONG" ? "🟢" : "🔴";
    msg = `${emoji} OPEN ${dir} ${details.symbol}\nEntry:$${details.price.toFixed(4)} SL:$${details.sl.toFixed(4)} TP:$${details.tp.toFixed(4)}\nScore:${details.score}\n[${(details.reasons || []).slice(0, 5).join(",")}]`;
  } else if (action === "PARTIAL") {
    msg = `📊 PARTIAL ${(details.direction || "").toUpperCase()} ${details.symbol}\n${((details.pct || 0) * 100).toFixed(0)}% closed @$${(details.exitPrice || 0).toFixed(4)}\n${details.reason}\nPnL:$${(details.pnl || 0).toFixed(2)}${feeNote(details)}`;
  } else if (action === "TRANCHE") {
    const dir = (details.direction || "").toUpperCase();
    msg = `📈 TRANCHE ${details.tranche} ${dir} ${details.symbol}\n+$${(details.addedMargin || 0).toFixed(2)} @$${(details.price || 0).toFixed(4)} | Total:$${(details.totalMargin || 0).toFixed(2)}\nAvg:$${(details.avgEntryPrice || 0).toFixed(4)} SL→$${(details.sl || 0).toFixed(4)}`;
  } else if (action === "DCA") {
    msg = `📉 DCA ${(details.direction || "").toUpperCase()} ${details.symbol}\n+50% @$${(details.price || 0).toFixed(4)} | Avg:$${(details.entryPrice || 0).toFixed(4)}\nMargin:$${(details.notional || 0).toFixed(2)}`;
  } else if (action === "WATCH") {
    msg = `👀 POSITION CHECK ${(details.direction || "").toUpperCase()} ${details.symbol}\nThe indicators no longer support this trade (${details.watch.reason}).\nClosing now would give $${details.watch.ifClosed.toFixed(2)}. Watch-only: the trade stays open.`;
  } else {
    // Net PnL from the closed-trade record; the price-based figure is only a
    // fallback because it ignores fees.
    const pnl = Number.isFinite(details.pnl) ? details.pnl : details.direction === "long"
      ? ((details.exitPrice || 0) - (details.entryPrice || 0)) * (details.size || 0)
      : ((details.entryPrice || 0) - (details.exitPrice || 0)) * (details.size || 0);
    const emoji = pnl >= 0 ? "💰" : "💸";
    msg = `${emoji} CLOSE ${(details.direction || "").toUpperCase()} ${details.symbol}\nExit:$${(details.exitPrice || 0).toFixed(4)} | ${details.exitReason || details.reason}\nPnL:$${pnl.toFixed(2)}${feeNote(details)}`;
    if (details.positionCheck) {
      const c = details.positionCheck;
      msg += `\n👀 Closing at the position check would have given $${c.ifClosed.toFixed(2)} instead of $${c.actual.toFixed(2)}`;
    }
  }
  await sendTelegram(msg, env);
}

export { sendTelegram, notifyTrade };
