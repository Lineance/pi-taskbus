import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_CONFIG, mergeConfig } from "../src/config.ts";
import { TaskStore } from "../src/model.ts";
import { serializePageTree } from "../src/serialize.ts";

function setup(config = DEFAULT_CONFIG) {
  const store = new TaskStore(config, () => {});
  store.commit({ type: "initialized", config });
  return store;
}

test("serialization covers statuses, summaries, dependencies, dirt and hidden archives", () => {
  const store = setup();
  store.commit({ type: "task_created", pageId: "P-1", title: "更新请求处理", checkpoints: [{ title: "检查现状", budgetSeconds: 120 }, { title: "实现验证", budgetSeconds: 280 }] });
  store.commit({ type: "task_created", pageId: "P-1", title: "修复登录", checkpoints: [{ title: "复现问题", budgetSeconds: 180 }] });
  store.commit({ type: "work_recorded", taskId: "T-1", checkpointId: "CP-1", callId: "c1", tool: "read", units: 1, isError: false, durationMs: 1 });
  store.commit({ type: "checkpoint_completed", id: "CP-1", summary: "已摸清现有逻辑" });
  store.commit({ type: "dependencies_changed", id: "T-1", dependencies: [{ id: "T-2", kind: "soft" }], reason: "先修登录" });
  store.commit({ type: "checkpoint_split", id: "CP-2", parts: [{ title: "实现", budgetSeconds: 140 }, { title: "验证", budgetSeconds: 140 }] });
  const text = serializePageTree(store.state, "P-1");
  const lines = text.split("\n");
  assert.equal(lines[0], `# Taskbus — P-1 "Default" [1/4 done]`);
  assert.equal(lines[1], "- [T-1] 更新请求处理 [pending 1/3, dirty] deps: soft T-2");
  assert.match(lines[2], / {2}- \[CP-1\] 检查现状 \[done, dirty\] 120s used \d+\.\ds — 已摸清现有逻辑/);
  assert.equal(lines[3], "  - [CP-4] 实现 [pending, dirty] 140s");
  assert.equal(lines[4], "  - [CP-5] 验证 [pending, dirty] 140s");
  assert.equal(lines[5], "- [T-2] 修复登录 [pending 0/1]");
  assert.equal(lines[6], "  - [CP-3] 复现问题 [pending] 180s");
  assert.equal(lines[7], "(1 archived checkpoint hidden)");
  assert.equal(text.includes("[CP-2]"), false);
});

test("ignored nodes render their reason and propagate certainty upward", () => {
  const store = setup();
  store.commit({ type: "task_created", pageId: "P-1", title: "待忽略任务", checkpoints: [{ title: "已放弃", budgetSeconds: 60 }] });
  store.commit({ type: "ignore_changed", id: "CP-1", ignored: true, reason: "推迟" });
  const text = serializePageTree(store.state, "P-1");
  const lines = text.split("\n");
  assert.equal(lines[0], `# Taskbus — P-1 "Default" [1/1 done]`);
  assert.equal(lines[1], "- [T-1] 待忽略任务 [ignored 1/1]");
  assert.equal(lines[2], "  - [CP-1] 已放弃 [ignored] 60s (推迟)");
});

test("empty pages render a writable placeholder and budgets-off omits sizes", () => {
  const store = setup();
  store.commit({ type: "page_created", title: "空白页" });
  const empty = serializePageTree(store.state, "P-2");
  assert.equal(empty.split("\n")[0], `# Taskbus — P-2 "空白页" [0/0 done]`);
  assert.equal(empty.split("\n")[1], "(empty page — write your tasks below)");
  const config = mergeConfig(DEFAULT_CONFIG, { budgetsEnabled: false });
  const free = setup(config);
  free.commit({ type: "task_created", pageId: "P-1", title: "无预算", checkpoints: [{ title: "自由验收" }] });
  const text = serializePageTree(free.state, "P-1");
  assert.equal(text.split("\n")[1], "- [T-1] 无预算 [pending 0/1]");
  assert.equal(text.split("\n")[2], "  - [CP-1] 自由验收 [pending]");
  assert.throws(() => serializePageTree(store.state, "P-404"), /P-404/);
});
