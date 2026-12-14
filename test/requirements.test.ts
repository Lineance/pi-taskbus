import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_CONFIG } from "../src/config.ts";
import { TaskStore, describeRequirement, transition, unmetRequirements, type CheckpointSpec, type Envelope, type Event, type Requirement } from "../src/model.ts";
import { serializePageTree } from "../src/serialize.ts";

function setup(verify?: Requirement | Requirement[], checkpoints: CheckpointSpec[] = [{ title: "a", budgetSeconds: 120 }, { title: "b", budgetSeconds: 120 }]) {
  const log: Envelope[] = [];
  const store = new TaskStore(DEFAULT_CONFIG, (entry) => log.push(structuredClone(entry)));
  store.commit({ type: "task_created", pageId: "P-1", title: "T", ...(verify !== undefined ? { requirements: verify } : {}), checkpoints });
  return { store, log };
}
function call(store: TaskStore, tool: string, detail: string, isError = false, checkpointId = "CP-2", files?: string[], taskId = "T-1") {
  store.commit({ type: "work_recorded", taskId, checkpointId, callId: `c-${Math.random().toString(36).slice(2)}`, tool, units: 1, isError, durationMs: 1, detail, ...(files ? { files } : {}) });
}

test("task verify gates the last completion until matching successful evidence exists", () => {
  const { store, log } = setup([{ tool: "bash", contains: "npm test", expectSuccess: true }]);
  store.commit({ type: "checkpoint_completed", id: "CP-1", summary: "half" });
  assert.throws(() => store.commit({ type: "checkpoint_completed", id: "CP-2", summary: "done" }), /T-1 requirements unmet.*npm test/);
  // A failed run does not satisfy expectSuccess.
  call(store, "bash", "npm test", true);
  assert.throws(() => store.commit({ type: "checkpoint_completed", id: "CP-2", summary: "done" }), /0\/1 matched calls/);
  call(store, "bash", "npm test");
  store.commit({ type: "checkpoint_completed", id: "CP-2", summary: "done" });
  // Replay preserves the gate; the accepted completion replays with its evidence.
  const restored = TaskStore.restore(log, DEFAULT_CONFIG, () => {});
  assert.equal(unmetRequirements(restored.state, restored.history, [{ tool: "bash", contains: "npm test", expectSuccess: true }], { taskId: "T-1" }).length, 0);
});

test("minCalls counts attributed calls per requirement", () => {
  const { store } = setup({ tool: "read", minCalls: 2 });
  call(store, "read", '{"path":"a.ts"}', false, "CP-2");
  // The gate fires when this completion would finish the task, so CP-1 completes freely.
  store.commit({ type: "checkpoint_completed", id: "CP-1", summary: "half" });
  assert.throws(() => store.commit({ type: "checkpoint_completed", id: "CP-2", summary: "done" }), /1\/2 matched calls/);
  call(store, "read", '{"path":"b.ts"}', false, "CP-2");
  store.commit({ type: "checkpoint_completed", id: "CP-2", summary: "done" });
});

test("checkpoint-level verify gates that checkpoint alone", () => {
  const { store } = setup(undefined, [{ title: "a", budgetSeconds: 120, requirements: { tool: "edit", minCalls: 1 } }, { title: "b", budgetSeconds: 120 }]);
  assert.throws(() => store.commit({ type: "checkpoint_completed", id: "CP-1", summary: "x" }), /CP-1 requirements unmet/);
  call(store, "edit", '{"path":"a.ts"}', false, "CP-1", ["a.ts"]);
  store.commit({ type: "checkpoint_completed", id: "CP-1", summary: "x" });
  const final = store.commit({ type: "checkpoint_completed", id: "CP-2", summary: "y" });
  assert.ok(final.notices.some((notice) => /T-1 completed without machine-checked evidence/.test(notice)));
});

test("the unverified-completion notice appears only once the session uses requirements", () => {
  const { store } = setup();
  // Sessions without any verify declaration keep the original silent behavior.
  const silent = store.commit({ type: "checkpoint_completed", id: "CP-1", summary: "x" });
  assert.equal(silent.notices.some((notice) => /machine-checked/.test(notice)), false);
  const last = store.commit({ type: "checkpoint_completed", id: "CP-2", summary: "y" });
  assert.equal(last.notices.some((notice) => /machine-checked/.test(notice)), false);
  // Once requirements exist anywhere, completing an unverified task gets the nudge.
  store.commit({ type: "task_created", pageId: "P-1", title: "验证任务", requirements: { tool: "bash", contains: "lint" }, checkpoints: [{ title: "跑 lint", budgetSeconds: 60 }] });
  store.commit({ type: "checkpoint_reopened", id: "CP-1", reason: "复查" });
  const after = store.commit({ type: "checkpoint_completed", id: "CP-1", summary: "复查完" });
  assert.ok(after.notices.some((notice) => /T-1 completed without machine-checked evidence/.test(notice)));
  // ...while the gated task itself stays silent beyond its own gate.
  call(store, "bash", "run lint", false, "CP-3", undefined, "T-2");
  const gatedDone = store.commit({ type: "checkpoint_completed", id: "CP-3", summary: "lint 通过" });
  assert.equal(gatedDone.notices.some((notice) => /machine-checked/.test(notice)), false);
});

test("after task_split the branch task's verify binds the whole subtree", () => {
  const { store } = setup([{ tool: "bash", contains: "npm test" }]);
  store.commit({ type: "task_split", taskId: "T-1", groups: [{ title: "child a", checkpointIds: ["CP-1"] }, { title: "child b", checkpointIds: ["CP-2"] }] });
  store.commit({ type: "checkpoint_completed", id: "CP-1", summary: "a" });
  assert.throws(() => store.commit({ type: "checkpoint_completed", id: "CP-2", summary: "b" }), /T-1 requirements unmet/);
  // After the split CP-2 belongs to child task T-3; evidence is still attributed to T-1's subtree.
  call(store, "bash", "npm test", false, "CP-2", undefined, "T-3");
  store.commit({ type: "checkpoint_completed", id: "CP-2", summary: "b" });
});

test("checkpoint splits drop uncarried verify rules with a notice", () => {
  const { store } = setup(undefined, [{ title: "a", budgetSeconds: 120, requirements: { tool: "bash", contains: "lint" } }, { title: "b", budgetSeconds: 120 }]);
  const result = store.commit({ type: "checkpoint_split", id: "CP-1", parts: [{ title: "p1", budgetSeconds: 60 }, { title: "p2", budgetSeconds: 60 }] });
  assert.ok(result.notices.some((notice) => /requirements were dropped/.test(notice)));
  const parts = result.ids.slice(1).map((id) => store.state.checkpoints[id]);
  assert.equal(parts.every((part) => part.requirements === undefined), true);
});

test("legacy journals with management-tool requirements replay sanitized, fresh ones reject", () => {
  const log: Envelope[] = [];
  const store = new TaskStore(DEFAULT_CONFIG, (entry) => log.push(structuredClone(entry)));
  store.commit({ type: "initialized", config: DEFAULT_CONFIG });
  store.commit({ type: "task_created", pageId: "P-1", title: "T", checkpoints: [{ title: "a", budgetSeconds: 120 }] });
  const legacy: Event = { type: "requirements_changed", id: "CP-1", requirements: [{ tool: "task_manage", minCalls: 1 }], reason: "pre-validation era" };
  // Fresh commits reject; the replay path with older semantics sanitizes instead of throwing.
  assert.throws(() => store.commit(structuredClone(legacy)), /never attributed/);
  store.state = transition(store.state, structuredClone(legacy), 7, Date.now(), log).state;
  assert.deepEqual(store.state.checkpoints["CP-1"].requirements, []);
});

test("requirement validation, messages and serialization", () => {
  assert.throws(() => setup({ tool: "bash" }), /must specify contains or minCalls/);
  assert.throws(() => setup({ tool: "bash", minCalls: 0 }), /minCalls/);
  assert.throws(() => setup({ contains: "x" } as unknown as Requirement), /tool/);
  assert.equal(describeRequirement({ tool: "bash", contains: "npm test", expectSuccess: true }), "bash containing 'npm test' with success");
  assert.equal(describeRequirement({ tool: "read", minCalls: 3 }), "read at least 3 calls");
  const { store, log } = setup([{ tool: "bash", contains: "npm test" }]);
  call(store, "bash", "npm test");
  const text = serializePageTree(store.state, "P-1", Date.now(), log);
  assert.match(text, /\(requirements 1\/1\)/);
  const unmet = unmetRequirements(store.state, log, [{ tool: "bash", contains: "npm test" }, { tool: "read", minCalls: 2 }], { taskId: "T-1" });
  assert.deepEqual(unmet, ["read at least 2 calls (0/2 matched calls)"]);
});
