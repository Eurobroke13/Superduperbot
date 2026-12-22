/** Regression tests for PR #75, which claimed this coverage but never committed it. */
import assert from "node:assert/strict";
import test from "node:test";
import { detectLiquidityTrap } from "../bot/indicators.js";
import { applyRegimeHysteresis } from "../bot/runner-utils.js";

test("trap: poking one level while ANOTHER sits overhead is not a trap", () => {
  // 100 broken by 1% and held; 110 untouched above. The old code called this a bull trap.
  const closes = [99, 100, 100.8, 100.9, 100.9];
  const highs = [99.5, 100.5, 101, 101, 101];
  const lows = [98.8, 99.6, 100.5, 100.7, 100.7];
  assert.equal(detectLiquidityTrap(100.9, closes, { supports: [], resistances: [100, 110] }, highs, lows), "none");
});

test("trap: same level broken then lost again is a trap, both directions", () => {
  assert.equal(detectLiquidityTrap(99, [99, 101, 99], { supports: [], resistances: [100] }, [99, 101, 99.5], [98, 99, 98.9]), "bull-trap");
  assert.equal(detectLiquidityTrap(101, [101, 99, 101], { supports: [100], resistances: [] }, [102, 101, 101.2], [101, 99, 100.5]), "bear-trap");
});

test("hysteresis: one dissenting vote does not flip; two do, after the dwell time", () => {
  const now = Date.now();
  const old = { label: "sideways", labelCommittedAt: new Date(now - 5 * 3600000).toISOString() };
  const first = applyRegimeHysteresis("bear", old, { now });
  assert.equal(first.label, "sideways");
  assert.equal(first.pendingCount, 1);
  const second = applyRegimeHysteresis("bear", { ...old, pendingLabel: "bear", pendingCount: 1 }, { now });
  assert.equal(second.label, "bear");
  const fresh = { ...old, labelCommittedAt: new Date(now - 3600000).toISOString(), pendingLabel: "bear", pendingCount: 5 };
  assert.equal(applyRegimeHysteresis("bear", fresh, { now }).label, "sideways");
  assert.equal(applyRegimeHysteresis("bull", { ...old, pendingLabel: "bear", pendingCount: 1 }, { now }).pendingCount, 1);
});
