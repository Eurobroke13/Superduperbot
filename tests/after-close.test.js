import assert from "node:assert/strict";
import test from "node:test";
import { afterExit, exitReviewText, reviewClosed, watchAfterClose } from "../bot/after-close.js";

const HOUR = 3600000, T = Date.parse("2026-12-24T10:00:00Z");
const bar = (high, low, time = T) => ({ time, open: 100, high, low, close: 100 });

test("too early = first 1 ATR further our way; right = first 1 ATR back; shorts mirrored", () => {
  assert.equal(afterExit("long", 100, 2, [bar(101, 99), bar(102, 99), bar(100, 90)]), "early");
  assert.equal(afterExit("long", 100, 2, [bar(101, 98), bar(110, 99)]), "right");
  assert.equal(afterExit("short", 100, 2, [bar(101, 98)]), "early");
  assert.equal(afterExit("short", 100, 2, [bar(102, 99)]), "right");
  assert.equal(afterExit("long", 100, 2, [bar(103, 97)]), null);
  assert.equal(afterExit("long", 100, 2, [bar(101, 99)]), null);
});

test("follows a closed trade hourly, ignores candles from before the close, then files one verdict", async () => {
  const state = {}, pos = { symbol: "A", direction: "long", atrVal: 2 };
  watchAfterClose(state, pos, 100, "stop-loss", T + 60000);
  let calls = 0;
  let candles = [bar(150, 50, T)];
  const look = (now) => reviewClosed(state, { now, _fetchCandles: async () => { calls++; return candles; } });
  await look(T + HOUR / 2);
  assert.equal(calls, 0, "not before an hour has passed");
  await look(T + 2 * HOUR);
  assert.equal(state.afterClose.length, 1, "the candle that was open at the close does not count");
  await look(T + 2.5 * HOUR);
  assert.equal(calls, 1);
  candles = [...candles, bar(103, 99, T + 3 * HOUR)];
  await look(T + 4 * HOUR);
  assert.deepEqual(state.exitReview, { "stop-loss": { early: 1, right: 0, unclear: 0 } });
  assert.equal(state.afterClose.length, 0);
  assert.match(exitReviewText(state), /stop-loss: too early 1, right 0/);
});

test("a quiet coin ends as unclear, a dead one is dropped, and nothing throws", async () => {
  const state = {};
  watchAfterClose(state, { symbol: "A", direction: "long", atrVal: 2 }, 100, "x", T);
  await reviewClosed(state, { now: T + 49 * HOUR, _fetchCandles: async () => [bar(101, 99, T + HOUR)] });
  assert.equal(state.exitReview.x.unclear, 1);
  watchAfterClose(state, { symbol: "B", direction: "long", atrVal: 2 }, 100, "x", T);
  const dead = { _fetchCandles: async () => { throw new Error("gone"); } };
  await reviewClosed(state, { now: T + 10 * HOUR, ...dead });
  assert.equal(state.afterClose.length, 1);
  await reviewClosed(state, { now: T + 80 * HOUR, ...dead });
  assert.equal(state.afterClose.length, 0);
  assert.match(exitReviewText({}), /No verdicts yet/);
});
