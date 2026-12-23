// =============================================================================
// SERVICE SYNC — the main bot and the runner are one strategy on two clocks.
// The code is shared, but each Railway service has its own variables, so one
// could quietly trade by different rules. Each run writes down the settings that
// affect trading; if the two services differ, the user is told once.
// Secrets are only noted as set / not set.
// =============================================================================
const RULES = [
  "MR_SINGLE_ENTRY", "MR_MEAN_TP", "MR_RANGE_CHECK", "MR_OI_FILTER", "MR_BTC_SHOCK_FILTER", "MR_LIMIT_ENTRIES",
  "MR_TRADING", "NEWS_FILTER", "POSITION_CHECK", "DECAYING_LIMITS", "LIVE_MODE",
  "REGIME_CONFIRMATIONS", "REGIME_H1_SEPARATION_PCT", "REGIME_MIN_DWELL_MINUTES"
];
const KEYS = ["ANTHROPIC_API_KEY", "LUNARCRUSH_API_KEY", "TELEGRAM_BOT_TOKEN"];
const STALE_MS = 2 * 3600000;

export async function compareServices(state, env, { sendTelegram = async () => {}, now = Date.now() } = {}) {
  const me = env.BOT_SERVICE || "main";
  const all = state.serviceSettings || (state.serviceSettings = {});
  all[me] = {
    at: now,
    settings: {
      ...Object.fromEntries(RULES.map(k => [k, env[k] || "default"])),
      ...Object.fromEntries(KEYS.map(k => [k, env[k] ? "set" : "missing"]))
    }
  };
  const { main, runner } = all;
  // Needs a recent run of both: right after a change one of them is out of date.
  if (!main || !runner || Math.min(main.at, runner.at) < now - STALE_MS) return [];
  const diff = [...RULES, ...KEYS].filter(k => main.settings[k] !== runner.settings[k])
    .map(k => `${k}: main=${main.settings[k]}, runner=${runner.settings[k]}`);
  const text = diff.join("\n");
  if (!diff.length) { state.serviceDiffSeen = null; return diff; }
  console.warn(`[SYNC] The two services have different settings: ${diff.join(" | ")}`);
  if (state.serviceDiffSeen?.text !== text) state.serviceDiffSeen = { text, since: now, told: false };
  // A setting is changed on one service first and on the other minutes later.
  if (!state.serviceDiffSeen.told && now - state.serviceDiffSeen.since >= 30 * 60000) {
    state.serviceDiffSeen.told = (await sendTelegram(`⚠️ The main bot and the runner have different settings in Railway, so they do not trade by the same rules:\n${text}\n\nMake them the same under Variables in both services.`, env)) !== false;
  }
  return diff;
}
