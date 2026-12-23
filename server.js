import { positionCheckSummary } from "./bot/position-check.js";
import express from "express";
import { initDb, pingDb } from "./db.js";
import { MONTHLY_BUDGET_USD, PAPER_CASH } from "./bot/config.js";
import { fetchAllTickers } from "./bot/market-data.js";
import { estimateMonthlySpend } from "./bot/stats.js";
import { loadState } from "./state-store.js";
import { runBot } from "./bot/deps.js";
import { authMiddleware, createRateLimiter } from "./bot/auth.js";

const app = express();
const port = process.env.PORT || 3000;
const limiter = createRateLimiter({ windowMs: 60000, maxRequests: 5 });
const BOT_INTERVAL_MINUTES = Number(process.env.BOT_INTERVAL_MINUTES || 15);
const BOT_START_DELAY_MS = Number(process.env.BOT_START_DELAY_MS || 15000);
const SCHEDULER_DISABLED = process.env.DISABLE_BOT_SCHEDULER === "true";

const scheduler = {
  running: false,
  lastStartedAt: null,
  lastFinishedAt: null,
  lastError: null,
  runCount: 0
};

async function sendTelegramAlert(text) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_CHAT_ID;
  if (!token || !chatId) return;
  try {
    await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      signal: AbortSignal.timeout(15_000),
      body: JSON.stringify({ chat_id: chatId, text: text.slice(0, 4000) })
    });
  } catch (err) {
    console.error("[TG-ALERT]", err.message);
  }
}


async function runScheduledBot(trigger = "scheduler") {
  if (scheduler.running) {
    console.log(`[SCHEDULER] Skipping ${trigger}: previous bot run still active`);
    return { skipped: true, reason: "already-running" };
  }

  scheduler.running = true;
  scheduler.lastStartedAt = new Date().toISOString();
  scheduler.lastError = null;
  console.log(`[SCHEDULER] Starting bot run (${trigger}) at ${scheduler.lastStartedAt}`);

  // Watchdog: one hung run would leave scheduler.running=true forever — every
  // future tick skips with "previous bot run still active" while /health keeps
  // answering, so Railway never restarts us. Exiting non-zero instead hands
  // recovery to Railway's ON_FAILURE restart, which also releases the pool
  // connections and the Postgres advisory lock the hung run is holding.
  const watchdogMinutes = Number(process.env.RUN_WATCHDOG_MINUTES || 12);
  const watchdog = setTimeout(() => {
    console.error(
      `[SCHEDULER] WATCHDOG: bot run (${trigger}) still active after ${watchdogMinutes} minutes — exiting so Railway restarts the service`
    );
    sendTelegramAlert(`🚨 BOT HUNG [${trigger}]\nRun exceeded ${watchdogMinutes} min, restarting service\n${scheduler.lastStartedAt}`)
      .finally(() => process.exit(1));
  }, watchdogMinutes * 60_000);

  try {
    await runBot(process.env);
    scheduler.runCount += 1;
    scheduler.lastFinishedAt = new Date().toISOString();
    console.log(`[SCHEDULER] Bot run completed at ${scheduler.lastFinishedAt}`);
    return { skipped: false, ok: true };
  } catch (error) {
    scheduler.lastError = error.message || String(error);
    scheduler.lastFinishedAt = new Date().toISOString();
    console.error("[SCHEDULER] Bot run failed:", scheduler.lastError);
    await sendTelegramAlert(`🚨 BOT CRASH [${trigger}]\n${scheduler.lastError}\n${scheduler.lastStartedAt}`);
    return { skipped: false, ok: false, error: scheduler.lastError };
  } finally {
    clearTimeout(watchdog);
    scheduler.running = false;
  }
}

app.get("/", (_, res) => res.send("Live"));

app.get("/health", async (_, res) => {
  try {
    // pingDb, not initDb: initDb short-circuits on its `initialized` flag, so
    // after the first success it stopped touching Postgres and happily reported
    // "connected" for a database that had been down for hours.
    await pingDb();
    res.json({ ok: true, database: "connected", scheduler });
  } catch (error) {
    console.error("[health]", error);
    res.status(500).json({ ok: false, error: error.message });
  }
});

app.get("/state", authMiddleware, async (_, res) => {
  try {
    const state = await loadState();
    res.json(state);
  } catch (error) {
    console.error("[state]", error);
    res.status(500).json({ ok: false, error: error.message });
  }
});

app.get("/pnl", async (_, res) => {
  try {
    const state = await loadState();
    const tickers = await fetchAllTickers();
    const priceMap = {};

    if (tickers) {
      for (const ticker of tickers) {
        priceMap[ticker.contract] = ticker.last;
      }
    }

    let totalUnrealized = 0;
    const positions = Object.values(state.positions || {});

    let text = "=== PORTFOLIO ===\n";
    text += `Cash: $${(state.cash || 0).toFixed(2)}\n`;
    text += `Regime: ${state.lastRegime?.label || "unknown"}\n\n`;

    if (positions.length === 0) {
      text += "No open positions.\n";
    } else {
      text += `=== ${positions.length} OPEN POSITIONS ===\n\n`;

      for (const pos of positions) {
        const currentPrice = priceMap[pos.symbol] || pos.entryPrice || 0;
        const rawPnl = pos.direction === "long"
          ? (currentPrice - pos.entryPrice) * pos.size
          : (pos.entryPrice - currentPrice) * pos.size;
        const pnl = Math.max(rawPnl, -(pos.notional || 0));
        const pnlPct = pos.notional > 0 ? (pnl / pos.notional) * 100 : 0;
        const hoursOpen = pos.openedAt
          ? ((Date.now() - new Date(pos.openedAt).getTime()) / 3600000).toFixed(1)
          : "?";
        const tranchesFilled = pos.tranches?.plan
          ? [
              pos.tranches.plan.tranche1?.filled,
              pos.tranches.plan.tranche2?.filled,
              pos.tranches.plan.tranche3?.filled
            ].filter(Boolean).length
          : "?";
        const icon = pnl >= 0 ? "PROFIT" : "LOSS";

        totalUnrealized += pnl;

        text += `${icon} ${pos.symbol}\n`;
        text += `   ${String(pos.direction || "").toUpperCase()} ${pos.leverage || "?"}x | Score:${pos.score ?? "?"}\n`;
        text += `   Entry: $${(pos.entryPrice || 0).toFixed(6)}  Now: $${currentPrice.toFixed(6)}\n`;
        text += `   PnL: $${pnl.toFixed(2)} (${pnlPct.toFixed(1)}%)\n`;
        text += `   SL: $${(pos.sl || 0).toFixed(6)}  TP: $${(pos.tp || 0).toFixed(6)}\n`;
        text += `   Margin: $${(pos.notional || 0).toFixed(2)} | ${pos.singleEntry ? "Single entry" : `Tranches: ${tranchesFilled}/3`}\n`;
        if (pos.mrPlan) text += `   Mean target: $${pos.mrPlan.meanTarget.toFixed(6)}${pos.mrPlan.meanHit ? " (hit)" : ""}\n`;
        text += `   DCA: ${pos.dcaApplied ? `yes @ $${(pos.dcaPrice || 0).toFixed(6)}` : "no"}\n`;
        if (pos.watch) text += `   Indicators: ${pos.watch.flaggedAt ? `AGAINST since ${pos.watch.flaggedAt.slice(0, 16)} (${pos.watch.reason})` : pos.watch.reason}\n`;
        text += `   Open: ${hoursOpen}h\n\n`;
      }
    }

    const totalRealized = (state.trades || []).reduce((sum, trade) => sum + (trade.pnl || 0), 0);
    const reservedMargin = positions.reduce((sum, pos) => sum + (pos.notional || 0), 0);
    const portfolioValue = (state.cash || 0) + reservedMargin + totalUnrealized;
    const wins = (state.trades || []).filter((trade) => (trade.pnl || 0) > 0).length;
    const totalTrades = (state.trades || []).length;
    const claudeSpend = estimateMonthlySpend(state.tokenUsage || { input: 0, output: 0 });

    text += "=== TOTALS ===\n";
    text += `Unrealized PnL: $${totalUnrealized.toFixed(2)}\n`;
    text += `Realized PnL:   $${totalRealized.toFixed(2)} (after fees)\n`;
    text += `Fees paid:      $${(state.trades || []).reduce((sum, t) => sum + (t.fees || 0), 0).toFixed(2)} on closed trades\n`;
    text += `Total PnL:      $${(totalUnrealized + totalRealized).toFixed(2)}\n`;
    text += `Portfolio Value: $${portfolioValue.toFixed(2)}\n`;
    text += `Started:         $${PAPER_CASH.toFixed(2)}\n`;
    text += `${positionCheckSummary(state)}\n`;
    text += `News blocks:     ${(state.newsBlocked || []).join(", ") || "none"}\n`;
    text += `Return:          ${(((portfolioValue + totalRealized - PAPER_CASH) / PAPER_CASH) * 100).toFixed(2)}%\n`;
    text += "\n=== STATS ===\n";
    text += `Trades: ${totalTrades} | Wins: ${wins} | WR: ${totalTrades > 0 ? ((wins / totalTrades) * 100).toFixed(1) : "N/A"}%\n`;
    text += `Claude: $${claudeSpend.toFixed(2)}/$${MONTHLY_BUDGET_USD.toFixed(2)}\n`;

    res.type("text/plain").send(text);
  } catch (error) {
    console.error("[pnl]", error);
    res.status(500).json({ ok: false, error: error.message });
  }
});

// Uppercase alias for convenience
app.get("/PNL", async (_, res) => {
  try {
    const state = await loadState();
    const tickers = await fetchAllTickers();
    const priceMap = {};

    if (tickers) {
      for (const ticker of tickers) {
        priceMap[ticker.contract] = ticker.last;
      }
    }

    let totalUnrealized = 0;
    const positions = Object.values(state.positions || {});

    let text = "=== PORTFOLIO ===\n";
    text += `Cash: $${(state.cash || 0).toFixed(2)}\n`;
    text += `Regime: ${state.lastRegime?.label || "unknown"}\n\n`;

    if (positions.length === 0) {
      text += "No open positions.\n";
    } else {
      text += `=== ${positions.length} OPEN POSITIONS ===\n\n`;

      for (const pos of positions) {
        const currentPrice = priceMap[pos.symbol] || pos.entryPrice || 0;
        const rawPnl = pos.direction === "long"
          ? (currentPrice - pos.entryPrice) * pos.size
          : (pos.entryPrice - currentPrice) * pos.size;
        const pnl = Math.max(rawPnl, -(pos.notional || 0));
        const pnlPct = pos.notional > 0 ? (pnl / pos.notional) * 100 : 0;
        const hoursOpen = pos.openedAt
          ? ((Date.now() - new Date(pos.openedAt).getTime()) / 3600000).toFixed(1)
          : "?";
        const tranchesFilled = pos.tranches?.plan
          ? [
              pos.tranches.plan.tranche1?.filled,
              pos.tranches.plan.tranche2?.filled,
              pos.tranches.plan.tranche3?.filled
            ].filter(Boolean).length
          : "?";
        const icon = pnl >= 0 ? "PROFIT" : "LOSS";

        totalUnrealized += pnl;

        text += `${icon} ${pos.symbol}\n`;
        text += `   ${String(pos.direction || "").toUpperCase()} ${pos.leverage || "?"}x | Score:${pos.score ?? "?"}\n`;
        text += `   Entry: $${(pos.entryPrice || 0).toFixed(6)}  Now: $${currentPrice.toFixed(6)}\n`;
        text += `   PnL: $${pnl.toFixed(2)} (${pnlPct.toFixed(1)}%)\n`;
        text += `   SL: $${(pos.sl || 0).toFixed(6)}  TP: $${(pos.tp || 0).toFixed(6)}\n`;
        text += `   Margin: $${(pos.notional || 0).toFixed(2)} | ${pos.singleEntry ? "Single entry" : `Tranches: ${tranchesFilled}/3`}\n`;
        if (pos.mrPlan) text += `   Mean target: $${pos.mrPlan.meanTarget.toFixed(6)}${pos.mrPlan.meanHit ? " (hit)" : ""}\n`;
        text += `   DCA: ${pos.dcaApplied ? `yes @ $${(pos.dcaPrice || 0).toFixed(6)}` : "no"}\n`;
        if (pos.watch) text += `   Indicators: ${pos.watch.flaggedAt ? `AGAINST since ${pos.watch.flaggedAt.slice(0, 16)} (${pos.watch.reason})` : pos.watch.reason}\n`;
        text += `   Open: ${hoursOpen}h\n\n`;
      }
    }

    const totalRealized = (state.trades || []).reduce((sum, trade) => sum + (trade.pnl || 0), 0);
    const reservedMargin = positions.reduce((sum, pos) => sum + (pos.notional || 0), 0);
    const portfolioValue = (state.cash || 0) + reservedMargin + totalUnrealized;
    const wins = (state.trades || []).filter((trade) => (trade.pnl || 0) > 0).length;
    const totalTrades = (state.trades || []).length;
    const claudeSpend = estimateMonthlySpend(state.tokenUsage || { input: 0, output: 0 });

    text += "=== TOTALS ===\n";
    text += `Unrealized PnL: $${totalUnrealized.toFixed(2)}\n`;
    text += `Realized PnL:   $${totalRealized.toFixed(2)} (after fees)\n`;
    text += `Fees paid:      $${(state.trades || []).reduce((sum, t) => sum + (t.fees || 0), 0).toFixed(2)} on closed trades\n`;
    text += `Total PnL:      $${(totalUnrealized + totalRealized).toFixed(2)}\n`;
    text += `Portfolio Value: $${portfolioValue.toFixed(2)}\n`;
    text += `Started:         $${PAPER_CASH.toFixed(2)}\n`;
    text += `${positionCheckSummary(state)}\n`;
    text += `News blocks:     ${(state.newsBlocked || []).join(", ") || "none"}\n`;
    text += `Return:          ${(((portfolioValue + totalRealized - PAPER_CASH) / PAPER_CASH) * 100).toFixed(2)}%\n`;
    text += "\n=== STATS ===\n";
    text += `Trades: ${totalTrades} | Wins: ${wins} | WR: ${totalTrades > 0 ? ((wins / totalTrades) * 100).toFixed(1) : "N/A"}%\n`;
    text += `Claude: $${claudeSpend.toFixed(2)}/$${MONTHLY_BUDGET_USD.toFixed(2)}\n`;

    res.type("text/plain").send(text);
  } catch (error) {
    console.error("[PNL]", error);
    res.status(500).json({ ok: false, error: error.message });
  }
});

app.get("/run", authMiddleware, limiter, async (_, res) => {
  try {
    const runResult = await runScheduledBot("manual");
    const state = await loadState();

    res.json({
      ok: runResult.ok !== false,
      runResult,
      message: "Bot run completed",
      runCount: state.runCount,
      lastRunAt: state.lastRunAt,
      lastPhase: state.lastPhase,
      openPositions: Object.keys(state.positions || {}).length,
      trades: (state.trades || []).length
    });
  } catch (error) {
    console.error("[run]", error);
    res.status(500).json({ ok: false, error: error.message });
  }
});

app.post("/admin/apply-seed", authMiddleware, async (req, res) => {
  try {
    const { readFileSync } = await import("fs");
    const { loadState, saveState } = await import("./state-store.js");
    const patch = JSON.parse(readFileSync(new URL("./seed-patch.json", import.meta.url), "utf8"));
    console.log(`[SEED] Applying patch (${patch.months}m backtest, generated ${patch.generatedAt})`);
    const state = await loadState();

    if (!state.regimeStats) state.regimeStats = {};
    let regimeUpdated = 0;
    for (const [regime, rs] of Object.entries(patch.regimeStats)) {
      const cur = state.regimeStats[regime];
      if (!cur || cur.count < rs.count) { state.regimeStats[regime] = rs; regimeUpdated++; }
    }

    if (!state.signalStats) state.signalStats = {};
    let sigUpdated = 0;
    for (const [sig, ss] of Object.entries(patch.signalStats)) {
      const cur = state.signalStats[sig];
      if (!cur || cur.count < ss.count) { state.signalStats[sig] = ss; sigUpdated++; }
    }

    await saveState(state);
    const msg = `Seed applied: ${regimeUpdated} regimes, ${sigUpdated} signals updated`;
    console.log(`[SEED] ✅ ${msg}`);
    res.json({ ok: true, message: msg, regimeUpdated, sigUpdated });
  } catch (err) {
    console.error("[SEED] apply-seed failed:", err.message);
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post("/admin/seed", authMiddleware, async (req, res) => {
  const months = Math.min(Number(req.query.months || 12), 24);
  console.log(`[SEED] Manual seed triggered via HTTP (months=${months})`);
  // Run in background — respond immediately so the HTTP connection doesn't timeout
  res.json({ ok: true, message: `Safe seed started for ${months} months. Check logs for progress.` });
  try {
    const { default: { execFile } } = await import("child_process");
    const { promisify } = await import("util");
    const execFileAsync = promisify(execFile);
    const { stdout, stderr } = await execFileAsync(
      "node",
      ["backtest.js", "--seed-safe", `--months`, String(months)],
      { cwd: process.cwd(), timeout: 600000 }
    );
    if (stdout) console.log("[SEED] Output:\n" + stdout);
    if (stderr) console.error("[SEED] Stderr:\n" + stderr);
    console.log("[SEED] Safe seed completed successfully");
  } catch (err) {
    console.error("[SEED] Safe seed failed:", err.message);
  }
});

app.listen(port, () => {
  console.log(`Server listening on ${port}`);
  if (SCHEDULER_DISABLED) {
    console.log("[SCHEDULER] Disabled by DISABLE_BOT_SCHEDULER=true");
    return;
  }

  const intervalMs = Math.max(1, BOT_INTERVAL_MINUTES) * 60 * 1000;
  console.log(`[SCHEDULER] Enabled: every ${BOT_INTERVAL_MINUTES} minutes, first run in ${BOT_START_DELAY_MS}ms`);
  setTimeout(() => {
    runScheduledBot("startup").catch(error =>
      console.error("[SCHEDULER] Startup run failed:", error.message || error)
    );
  }, Math.max(0, BOT_START_DELAY_MS));
  setInterval(() => {
    runScheduledBot("interval").catch(error =>
      console.error("[SCHEDULER] Interval run failed:", error.message || error)
    );
  }, intervalMs);
});
