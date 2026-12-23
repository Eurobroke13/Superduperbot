import assert from "node:assert/strict";
import test from "node:test";
import { classifyClaudeError, noteBudgetReached, noteClaudeFailure } from "../bot/claude-alerts.js";
import { callClaudeBudgeted } from "../bot/claude.js";

const env = { ANTHROPIC_API_KEY: "k", TELEGRAM_BOT_TOKEN: "t", TELEGRAM_CHAT_ID: "1" };
// Verbatim from the Railway log of 2026-12-22.
const CREDIT = '{"type":"error","error":{"type":"invalid_request_error","message":"Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits."},"request_id":"req_x"}';
const HOUR = 3600000;

/** Fakes both Anthropic and Telegram at the network level. */
async function withNet(net, fn) {
  const real = globalThis.fetch;
  const sent = [];
  globalThis.fetch = async (url, opts) => {
    if (String(url).includes("telegram")) {
      if (net.telegramDown) return { ok: false, text: async () => "down" };
      sent.push(JSON.parse(opts.body).text);
      return { ok: true };
    }
    if (net.error) return { ok: false, status: net.status || 400, text: async () => net.error };
    return { ok: true, json: async () => ({ usage: {}, content: [{ text: '{"a":1}' }] }) };
  };
  try { await fn(sent); } finally { globalThis.fetch = real; }
}
const ask = (state) => callClaudeBudgeted("hi", env, state);

test("real credit error: one alert, still throws, one recovery message", async () => {
  const net = { error: CREDIT };
  const state = {};
  await withNet(net, async (sent) => {
    for (let i = 0; i < 9; i++) await assert.rejects(ask(state), /credit balance/);
    assert.equal(sent.length, 1);
    assert.match(sent[0], /CANNOT OPEN TRADES[\s\S]*out of credit/);
    assert.equal(state.claudeAlert.failures, 9);
    net.error = null;
    assert.equal(await ask(state), '{"a":1}');
    await ask(state);
    assert.equal(sent.length, 2);
    assert.match(sent[1], /answering again/);
    assert.equal(state.claudeAlert, undefined);
  });
});

test("alert survives a restart (state round-trips through JSON)", async () => {
  await withNet({ error: CREDIT }, async (sent) => {
    let state = {};
    await assert.rejects(ask(state));
    state = JSON.parse(JSON.stringify(state));
    await assert.rejects(ask(state));
    assert.equal(sent.length, 1);
  });
});

test("if Telegram is down the alert is retried, not lost", async () => {
  const net = { error: CREDIT, telegramDown: true };
  const state = {};
  await withNet(net, async (sent) => {
    await assert.rejects(ask(state));
    net.telegramDown = false;
    await assert.rejects(ask(state));
    assert.equal(sent.length, 1);
  });
});

test("brief hiccups stay quiet; three in a row alert", async () => {
  const net = { error: "overloaded", status: 529 };
  const state = {};
  await withNet(net, async (sent) => {
    await assert.rejects(ask(state)); await assert.rejects(ask(state));
    net.error = null; await ask(state);
    assert.equal(sent.length, 0, "no alert and no pointless recovery message");
    net.error = "overloaded";
    for (let i = 0; i < 3; i++) await assert.rejects(ask(state));
    assert.equal(sent.length, 1);
  });
});

test("reminds after 12h, and at once when the cause becomes permanent", async () => {
  const sent = [];
  const send = async (m) => { sent.push(m); return true; };
  const state = {};
  const fail = (msg, now) => noteClaudeFailure(state, env, new Error(msg), { send, now });
  for (let i = 0; i < 3; i++) await fail("Claude 529: x", 0 + i + 1);
  assert.equal(sent.length, 1);
  await fail(`Claude 400: ${CREDIT}`, HOUR);
  assert.equal(sent.length, 2);
  await fail(`Claude 400: ${CREDIT}`, 12 * HOUR);
  assert.equal(sent.length, 2);
  await fail(`Claude 400: ${CREDIT}`, 13 * HOUR);
  assert.equal(sent.length, 3);
});

test("error kinds, and the monthly budget alert fires once per month", async () => {
  assert.equal(classifyClaudeError("Claude 401: bad key"), "key");
  assert.equal(classifyClaudeError("CLAUDE_LIMIT_FALLBACK"), "spend-limit");
  assert.equal(classifyClaudeError("The operation was aborted due to timeout"), "transient");
  const sent = [];
  const send = async (m) => { sent.push(m); return true; };
  const state = { tokenUsage: { month: "2026-11" } };
  await noteBudgetReached(state, env, 36, 40, { send });
  await noteBudgetReached(state, env, 37, 40, { send });
  assert.equal(sent.length, 1);
  state.tokenUsage.month = "2027-0";
  await noteBudgetReached(state, env, 36, 40, { send });
  assert.equal(sent.length, 2);
});
