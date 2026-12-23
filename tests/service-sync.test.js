import assert from "node:assert/strict";
import test from "node:test";
import { compareServices } from "../bot/service-sync.js";

const MIN = 60000;

test("same settings: silent. Different: one message after 30 minutes, no secrets", async () => {
  const state = {}, sent = [];
  const run = (minute, env) => compareServices(state, env, { now: 1e12 + minute * MIN, sendTelegram: async (m) => { sent.push(m); return true; } });
  const runner = { BOT_SERVICE: "runner", ANTHROPIC_API_KEY: "sk-secret" };
  const main = { ANTHROPIC_API_KEY: "sk-secret" };
  const warn = console.warn; console.warn = () => {};
  try {
    await run(0, runner);
    assert.deepEqual(await run(2, main), []);
    for (let m = 5; m <= 60; m += 5) await run(m, { ...runner, MR_OI_FILTER: "false" });
    assert.equal(sent.length, 1);
    assert.match(sent[0], /MR_OI_FILTER: main=default, runner=false/);
    assert.ok(!JSON.stringify([sent, state]).includes("sk-secret"));
    assert.deepEqual(await run(65, { ...runner }), [], "fixed");
    await run(300, { BOT_SERVICE: "runner" });
    assert.equal(sent.length, 1, "a service that has not run for hours is not compared");
  } finally { console.warn = warn; }
});
