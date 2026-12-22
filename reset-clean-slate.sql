-- ============================================================================
-- CLEAN-SLATE RESET — Superduperbot, December 2026
--
-- Clears every learned store that was built under the OLD setup classifier
-- (the one that labelled 78.9% of candidates `liquidity-trap`), so the
-- post-PR-#75 system starts from genuinely fresh data.
--
-- RUN IT IN STAGES. Step 1 shows you what exists. Step 2 takes a safety copy.
-- Step 3 is the destructive part and is wrapped in a transaction you must
-- COMMIT yourself. Step 4 verifies.
--
-- PREREQUISITES
--   * All bot services stopped (main scheduler off, crons cleared). A run
--     mid-reset will write stale state back over the top.
--   * Your superduperbot-core-2026-12-22.sql dump is on your laptop. After
--     this, it is the ONLY copy of the 575-trade history.
-- ============================================================================


-- ─── STEP 1 — look before you leap ──────────────────────────────────────────
-- Run this on its own and read the output.

SELECT 'trades'       AS store, count(*)::text AS value FROM trades
UNION ALL
SELECT 'decision_log', count(*)::text FROM decision_log
UNION ALL
SELECT 'cash',            (state->>'cash') FROM bot_state WHERE state_key='bot_state_v1'
UNION ALL
SELECT 'peakValue',       (state->>'peakValue') FROM bot_state WHERE state_key='bot_state_v1'
UNION ALL
SELECT 'drawdown',        (state->>'drawdown') FROM bot_state WHERE state_key='bot_state_v1'
UNION ALL
SELECT 'circuitBreaker',  (state->>'circuitBreakerActive') FROM bot_state WHERE state_key='bot_state_v1'
UNION ALL
SELECT 'open positions',  (SELECT count(*)::text FROM jsonb_object_keys(state->'positions')) FROM bot_state WHERE state_key='bot_state_v1'
UNION ALL
SELECT 'signalStats',     (SELECT count(*)::text FROM jsonb_object_keys(state->'signalStats')) FROM bot_state WHERE state_key='bot_state_v1'
UNION ALL
SELECT 'dynamicWeights',  (SELECT count(*)::text FROM jsonb_object_keys(state->'dynamicWeights')) FROM bot_state WHERE state_key='bot_state_v1'
UNION ALL
SELECT 'coinHistory',     (SELECT count(*)::text FROM jsonb_object_keys(state->'coinHistory')) FROM bot_state WHERE state_key='bot_state_v1';

-- If `open positions` returns anything other than 0, STOP — deal with those
-- positions before resetting, or they become orphans with no trade record.


-- ─── STEP 2 — safety copy inside the database ───────────────────────────────
-- Cheap, instant, and lets you undo without touching your laptop dumps.

CREATE TABLE IF NOT EXISTS bot_state_backup_20261222 AS
  SELECT * FROM bot_state;

CREATE TABLE IF NOT EXISTS trades_backup_20261222 AS
  SELECT * FROM trades;

SELECT 'bot_state_backup' AS t, count(*) FROM bot_state_backup_20261222
UNION ALL
SELECT 'trades_backup', count(*) FROM trades_backup_20261222;
-- Expect 1 and 570. If not, do not continue.


-- ─── STEP 3 — the reset (destructive) ───────────────────────────────────────
-- BEGIN ... COMMIT is deliberate: inspect the SELECT at the end, then decide.

BEGIN;

-- 3a. The trade history. Everything downstream derives from this:
--     signalStats, dynamicWeights, setup/approval stats, Kelly sizing,
--     drift warning and live health all recompute from state.trades.
TRUNCATE trades RESTART IDENTITY;

-- 3b. decision_log — scan decisions from the old classifier. Optional:
--     comment out if you want the old block-reason mix for comparison.
--     (It is already capped at 50k rows by pruneDecisionLog.)
TRUNCATE decision_log RESTART IDENTITY;

-- 3c. The state blob.
UPDATE bot_state
SET state = state
    -- Learned stores, all old-classifier artefacts
    || jsonb_build_object('trades',            '[]'::jsonb)
    || jsonb_build_object('signalStats',       '{}'::jsonb)
    || jsonb_build_object('dynamicWeights',    '{}'::jsonb)
    || jsonb_build_object('disabledSignals',   '[]'::jsonb)
    || jsonb_build_object('coinHistory',       '{}'::jsonb)
    || jsonb_build_object('lastWeightUpdate',  '0'::jsonb)
    -- regimeStats is CUMULATIVE and never self-heals — must be reset by hand
    || jsonb_build_object('regimeStats', jsonb_build_object(
         'bull',     jsonb_build_object('wins',0,'losses',0,'totalPnl',0,'count',0),
         'bear',     jsonb_build_object('wins',0,'losses',0,'totalPnl',0,'count',0),
         'sideways', jsonb_build_object('wins',0,'losses',0,'totalPnl',0,'count',0)
       ))
    -- Drawdown memory. peakValue was 12,303 from April; against ~10.4k cash
    -- that is a 15.3% drawdown vs the 15% DRAWDOWN_LIMIT, so the circuit
    -- breaker fires on EVERY entry attempt. Re-anchor the peak to current cash.
    || jsonb_build_object('peakValue', state->'cash')
    || jsonb_build_object('drawdown', '0'::jsonb)
    || jsonb_build_object('circuitBreakerActive', 'false'::jsonb)
    -- Session cruft that should not carry a four-month gap
    || jsonb_build_object('cooldowns',         '{}'::jsonb)
    || jsonb_build_object('claudeValidations', '{}'::jsonb)
    || jsonb_build_object('_pendingTrades',    '[]'::jsonb)
    || jsonb_build_object('executionLog',      '[]'::jsonb)
    || jsonb_build_object('paperTrades',       '[]'::jsonb)
    -- Stale regime: force a fresh detection on the first run rather than
    -- inheriting an August label into the new hysteresis logic.
    || jsonb_build_object('lastRegime', 'null'::jsonb)
    -- Fresh start marker, so analyze-trades.js can bound the new era
    || jsonb_build_object('startedAt', to_jsonb(now()::text)),
    updated_at = now()
WHERE state_key = 'bot_state_v1';

-- Inspect before committing:
SELECT
  (state->>'cash')                  AS cash,
  (state->>'peakValue')             AS peak_value,
  (state->>'drawdown')              AS drawdown,
  (state->>'circuitBreakerActive')  AS circuit_breaker,
  (SELECT count(*) FROM jsonb_object_keys(state->'signalStats'))    AS signal_stats,
  (SELECT count(*) FROM jsonb_object_keys(state->'dynamicWeights')) AS dyn_weights,
  (SELECT count(*) FROM jsonb_object_keys(state->'coinHistory'))    AS coin_history,
  (state->'regimeStats'->'bull'->>'count')                          AS bull_count,
  (state->>'startedAt')                                             AS started_at
FROM bot_state WHERE state_key='bot_state_v1';

-- Expect: peak_value == cash, drawdown 0, circuit_breaker false,
--         signal_stats/dyn_weights/coin_history all 0, bull_count 0.
--
-- Happy?   COMMIT;
-- Not?     ROLLBACK;


-- ─── STEP 4 — after COMMIT, verify ──────────────────────────────────────────
-- SELECT count(*) FROM trades;        -- expect 0
-- SELECT count(*) FROM decision_log;  -- expect 0


-- ─── UNDO (only before you start trading) ───────────────────────────────────
-- BEGIN;
--   DELETE FROM bot_state WHERE state_key='bot_state_v1';
--   INSERT INTO bot_state SELECT * FROM bot_state_backup_20261222;
--   INSERT INTO trades SELECT * FROM trades_backup_20261222;
-- COMMIT;
--
-- Drop the backup tables once you are satisfied (they cost volume space):
--   DROP TABLE bot_state_backup_20261222, trades_backup_20261222;
