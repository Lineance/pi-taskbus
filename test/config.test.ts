import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_CONFIG, confidenceColor, loadConfig, mergeConfig, renderPrompt } from "../src/config.ts";

test("global and trusted project config inherit scalars and replace thresholds", () => {
  const dir = mkdtempSync(join(tmpdir(), "taskbus-config-"));
  try {
    const agent = join(dir, "agent"), cwd = join(dir, "project");
    mkdirSync(agent); mkdirSync(join(cwd, ".pi"), { recursive: true });
    writeFileSync(join(agent, "taskbus.json"), JSON.stringify({ decay: 0.9, reminderEvery: 7, maxBudgetSeconds: 450 }));
    writeFileSync(join(cwd, ".pi", "taskbus.json"), JSON.stringify({ decay: 0.85, maxBudgetSeconds: 600, thresholds: [{ id: "custom", below: 0.5, color: "warning", prompt: "拆分 {checkpointId}" }] }));
    const config = loadConfig(agent, cwd, ".pi", true);
    assert.equal(config.decay, 0.85);
    assert.equal(config.reminderEvery, 7);
    assert.equal(config.thresholds.length, 1);
    assert.equal(config.maxBudgetSeconds, 600);
    const untrusted = loadConfig(agent, cwd, ".pi", false);
    assert.equal(untrusted.decay, 0.9);
    assert.equal(untrusted.maxBudgetSeconds, 450);
    writeFileSync(join(cwd, ".pi", "taskbus.json"), "{");
    assert.throws(() => loadConfig(agent, cwd, ".pi", true), /taskbus.json/);
  } finally { rmSync(dir, { recursive: true }); }
});

test("configuration validates decay, thresholds and prompts", () => {
  for (const decay of [0, 1, -1, NaN, Infinity]) assert.throws(() => mergeConfig(DEFAULT_CONFIG, { decay }));
  assert.throws(() => mergeConfig(DEFAULT_CONFIG, { checkpointLimit: 0 }));
  assert.equal(DEFAULT_CONFIG.maxBudgetSeconds, 300);
  for (const maxBudgetSeconds of [0, -1, 1.5, Infinity, 2 ** 31, "300", null]) {
    assert.throws(() => mergeConfig(DEFAULT_CONFIG, { maxBudgetSeconds }), /maxBudgetSeconds/);
  }
  assert.throws(() => mergeConfig(DEFAULT_CONFIG, { spellingMistake: 1 }));
  assert.throws(() => mergeConfig(DEFAULT_CONFIG, { thresholds: [DEFAULT_CONFIG.thresholds[0], DEFAULT_CONFIG.thresholds[0]] }));
  assert.equal(confidenceColor(0.8, DEFAULT_CONFIG), "success");
  assert.equal(confidenceColor(0.5, DEFAULT_CONFIG), "warning");
  assert.equal(confidenceColor(0.2, DEFAULT_CONFIG), "error");
  assert.equal(renderPrompt("{checkpointId} {confidence} {unknown}", { checkpointId: "CP-1", confidence: "50%" }), "CP-1 50% {unknown}");
});

test("budgetsEnabled defaults to true, merges as scalar and rejects non-boolean values", () => {
  assert.equal(DEFAULT_CONFIG.budgetsEnabled, true);
  assert.equal(mergeConfig(DEFAULT_CONFIG, { budgetsEnabled: false }).budgetsEnabled, false);
  assert.equal(mergeConfig(mergeConfig(DEFAULT_CONFIG, { budgetsEnabled: false }), { decay: 0.9 }).budgetsEnabled, false);
  for (const budgetsEnabled of [0, 1, "off", null]) {
    assert.throws(() => mergeConfig(DEFAULT_CONFIG, { budgetsEnabled }), /budgetsEnabled/);
  }
});

test("countdownReports accepts threshold arrays, call intervals and merges as scalar", () => {
  assert.equal(DEFAULT_CONFIG.countdownReports, 1);
  assert.deepEqual(mergeConfig(DEFAULT_CONFIG, { countdownReports: [10, 50, 30] }).countdownReports, [50, 30, 10]);
  assert.deepEqual(mergeConfig(DEFAULT_CONFIG, { countdownReports: [] }).countdownReports, []);
  assert.equal(mergeConfig(DEFAULT_CONFIG, { countdownReports: 5 }).countdownReports, 5);
  assert.equal(mergeConfig(mergeConfig(DEFAULT_CONFIG, { countdownReports: 5 }), { decay: 0.9 }).countdownReports, 5);
  for (const bad of [[0], [100], ["x" as never], [30, 30], Array.from({ length: 11 }, (_, i) => i + 1)]) {
    assert.throws(() => mergeConfig(DEFAULT_CONFIG, { countdownReports: bad }), /countdownReports/);
  }
  for (const bad of [0, -1, 2.5, 1001]) {
    assert.throws(() => mergeConfig(DEFAULT_CONFIG, { countdownReports: bad }), /countdownReports/);
  }
  assert.throws(() => mergeConfig(DEFAULT_CONFIG, { countdownReports: "every" as never }), /countdownReports/);
});

test("defaultEnabled defaults to true, merges as scalar and rejects non-boolean values", () => {
  assert.equal(DEFAULT_CONFIG.defaultEnabled, true);
  assert.equal(mergeConfig(DEFAULT_CONFIG, { defaultEnabled: false }).defaultEnabled, false);
  assert.throws(() => mergeConfig(DEFAULT_CONFIG, { defaultEnabled: "off" }), /defaultEnabled/);
});
