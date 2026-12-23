import assert from "node:assert/strict";
import test from "node:test";
import { printPortfolioSummary } from "../bot/adaptation.js";

test("the balance line includes open gains and losses at live prices", () => {
  const state = {
    cash: 900, peakValue: 1000, trades: [], tokenUsage: { input: 0, output: 0 },
    positions: { A: { symbol: "A", direction: "long", entryPrice: 10, size: 10, notional: 100 } }
  };
  const lines = [], log = console.log;
  console.log = (m) => lines.push(m);
  try {
    printPortfolioSummary(state, { A: 6 });
    printPortfolioSummary(state, { A: 12 });
    printPortfolioSummary(state);
  } finally { console.log = log; }
  assert.match(lines[0], /=== \$960\.00 .*open:-\$40\.00.*DD:4\.0%/);
  assert.match(lines[1], /=== \$1020\.00 .*open:\+\$20\.00.*DD:0\.0%/);
  assert.match(lines[2], /=== \$1000\.00 /);
});
