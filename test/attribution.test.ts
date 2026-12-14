import { test } from "node:test";
import assert from "node:assert/strict";
import { Attribution } from "../src/attribution.ts";
import { DEFAULT_CONFIG } from "../src/config.ts";
import { TaskStore, checkpointCalls, checkpointChanges, type Envelope } from "../src/model.ts";

function setup() {
  const store = new TaskStore(DEFAULT_CONFIG, () => {});
  store.commit({ type: "task_created", pageId: "P-1", title: "A", checkpoints: [{ title: "a", budgetSeconds: 120 }, { title: "b", budgetSeconds: 120 }] });
  const guard = new Attribution(new Set(["task_manage"]));
  guard.begin("root", { taskId: "T-1", checkpointId: "CP-1" }, store.state);
  return { state: store.state, guard };
}

test("direct work requires a gateway; management is directly reachable", () => {
  const { state, guard } = setup();
  assert.match(guard.gate({ toolName: "read", toolCallId: "direct" }, state)!, /task_run/);
  assert.equal(guard.gate({ toolName: "task_manage", toolCallId: "manage" }, state), undefined);
  assert.match(guard.gate({ toolName: "task_manage", toolCallId: "nested", parentToolCallId: "root" }, state)!, /directly/);
  assert.match(guard.gate({ toolName: "bash", toolCallId: "unknown", parentToolCallId: "other" }, state)!, /no valid/);
});

test("successful and executed-error leaf tools each consume a unit", () => {
  const { state, guard } = setup();
  guard.gate({ toolName: "read", toolCallId: "r", parentToolCallId: "root" }, state);
  guard.executed("r");
  const record = guard.end("r", false, 12)!;
  assert.equal(record.units, 1);
  assert.equal(record.checkpointId, "CP-1");
  guard.gate({ toolName: "bash", toolCallId: "b", parentToolCallId: "root" }, state);
  assert.equal(guard.end("b", true, 5)!.units, 1);
  assert.equal(guard.finish("root").records.length, 2);
  assert.deepEqual(guard.activeTasks(), []);
});

test("blocked and pre-execution-aborted calls consume zero units", () => {
  const { state, guard } = setup();
  guard.gate({ toolName: "bash", toolCallId: "blocked", parentToolCallId: "root" }, state);
  assert.equal(guard.end("blocked", true), undefined);
  assert.deepEqual(guard.finish("root").records, []);
});

test("nested execution counts actual leaf tools and retains wrapper audit", () => {
  const { state, guard } = setup();
  guard.gate({ toolName: "codemode", toolCallId: "code", parentToolCallId: "root" }, state);
  guard.gate({ toolName: "read", toolCallId: "read", parentToolCallId: "code" }, state);
  guard.executed("read");
  assert.equal(guard.end("read", false, 3)!.units, 1);
  guard.executed("code");
  assert.equal(guard.end("code", false, 4)!.units, 0);
  const audit = guard.finish("root");
  assert.equal(audit.records.reduce((sum, item) => sum + item.units, 0), 1);
});

test("wrapper with only blocked children is itself the executed leaf", () => {
  const { state, guard } = setup();
  guard.gate({ toolName: "wrapper", toolCallId: "w", parentToolCallId: "root" }, state);
  guard.gate({ toolName: "read", toolCallId: "r", parentToolCallId: "w" }, state);
  guard.end("r", true);
  guard.executed("w");
  assert.equal(guard.end("w", false, 1)!.units, 1);
});

test("concurrent gateways isolate checkpoint bindings and notices", () => {
  const { state, guard } = setup();
  guard.begin("second", { taskId: "T-1", checkpointId: "CP-2" }, state);
  guard.gate({ toolName: "read", toolCallId: "first-read", parentToolCallId: "root" }, state);
  guard.gate({ toolName: "read", toolCallId: "second-read", parentToolCallId: "second" }, state);
  assert.equal(guard.end("second-read", false, 1)!.checkpointId, "CP-2");
  guard.notify("second-read", ["提醒 2"]);
  assert.equal(guard.end("first-read", false, 1)!.checkpointId, "CP-1");
  assert.deepEqual(guard.finish("root").notices, []);
  assert.deepEqual(guard.finish("second").notices, ["提醒 2"]);
});


test("attributed calls carry argument details and mutating file paths", () => {
  const log: Envelope[] = [];
  const store = new TaskStore(DEFAULT_CONFIG, (entry) => log.push(structuredClone(entry)));
  store.commit({ type: "task_created", pageId: "P-1", title: "A", checkpoints: [{ title: "a", budgetSeconds: 120 }] });
  const attribution = new Attribution(new Set());
  attribution.begin("root", { taskId: "T-1", checkpointId: "CP-1" }, store.state);
  attribution.gate({ toolCallId: "root/1", parentToolCallId: "root", toolName: "read", input: { path: "src/auth/login.ts" } }, store.state);
  attribution.gate({ toolCallId: "root/2", parentToolCallId: "root", toolName: "edit", input: { path: "src/auth/login.ts", oldText: "a".repeat(300) } }, store.state);
  attribution.gate({ toolCallId: "root/3", parentToolCallId: "root", toolName: "bash", input: { command: "npm test" } }, store.state);
  attribution.gate({ toolCallId: "root/4", parentToolCallId: "root", toolName: "write", input: { path: "docs/new.md", content: "one\ntwo\nthree" } }, store.state);
  attribution.gate({ toolCallId: "root/5", parentToolCallId: "root", toolName: "edit", input: { path: "src/a.ts", edits: [{ oldText: "a\nb\nc", newText: "a\nx\ny\nc" }] } }, store.state);
  attribution.gate({ toolCallId: "root/6", parentToolCallId: "root", toolName: "write", input: { path: "docs/eol.md", content: "one\ntwo\n" } }, store.state);
  for (const id of ["root/1", "root/2", "root/3", "root/4", "root/5", "root/6"]) {
    attribution.executed(id);
    attribution.end(id, false, 5);
  }
  const audit = attribution.finish("root");
  assert.equal(audit.records.length, 6);
  assert.match(audit.records[0].detail!, /src\/auth\/login\.ts/);
  assert.deepEqual(audit.records[1].files, ["src/auth/login.ts"]);
  assert.equal(audit.records[0].files, undefined);
  assert.match(audit.records[2].detail!, /npm test/);
  assert.ok(audit.records[1].detail!.length <= 200);
  assert.deepEqual(audit.records[1].addedLines, undefined, "read-only style edit without text gives no counts");
  assert.deepEqual({ added: audit.records[3].addedLines, removed: audit.records[3].removedLines }, { added: 3, removed: 0 });
  assert.deepEqual({ added: audit.records[4].addedLines, removed: audit.records[4].removedLines }, { added: 2, removed: 1 });
  assert.deepEqual({ added: audit.records[5].addedLines, removed: audit.records[5].removedLines }, { added: 2, removed: 0 }, "a trailing newline is not an extra line");
  for (const record of audit.records) {
    store.commit({ type: "work_recorded", taskId: "T-1", checkpointId: "CP-1", callId: record.callId, tool: record.tool, units: record.units, isError: record.isError, durationMs: record.durationMs, ...(record.detail ? { detail: record.detail } : {}), ...(record.files ? { files: record.files } : {}), ...(record.addedLines !== undefined ? { addedLines: record.addedLines, removedLines: record.removedLines } : {}) });
  }
  const restored = TaskStore.restore(log, DEFAULT_CONFIG, () => {});
  const calls = checkpointCalls(restored.history, restored.state, {});
  assert.equal(calls.length, 6);
  assert.match(calls.find((call) => call.tool === "bash")!.detail!, /npm test/);
  assert.deepEqual(checkpointCalls(restored.history, restored.state, { checkpointId: "CP-1", limit: 2 }).length, 2);
  const changes = checkpointChanges(restored.history, restored.state, {});
  assert.deepEqual(changes, [{ checkpointId: "CP-1", taskId: "T-1", files: ["src/auth/login.ts", "docs/new.md", "src/a.ts", "docs/eol.md"], calls: 4, addedLines: 7, removedLines: 1 }]);
  assert.throws(() => checkpointCalls(restored.history, restored.state, { taskId: "T-404" }), /not found/);
  assert.throws(() => checkpointChanges(restored.history, restored.state, { checkpointId: "CP-404" }), /not found/);
});
