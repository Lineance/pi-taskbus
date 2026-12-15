import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import type { ExtensionAPI, Theme } from "@earendil-works/pi-coding-agent";
import taskbus, { ENTRY_TYPE } from "../src/index.ts";
import { DEFAULT_CONFIG } from "../src/config.ts";
import { TaskStore, type Envelope } from "../src/model.ts";

// This harness exposes lifecycle fault injection; sdk.test.ts exercises Pi's real dispatcher.
function harness() {
  const dir = mkdtempSync(join(tmpdir(), "taskbus-extension-"));
  const all: { type: "custom"; customType: string; data: Envelope }[] = [];
  let branch = all;
  let appendFails = false;
  const handlers = new Map<string, (...args: any[]) => any>();
  const tools = new Map<string, any>();
  const commands = new Map<string, any>();
  const shortcuts = new Map<string, any>();
  const widgets = new Map<string, any>();
  const widgetCalls: { key: string; placement?: string }[] = [];
  const messages: { customType?: string; content: string; display: boolean }[] = [];
  const notifications: string[] = [];
  const activeTools: string[] = ["read", "task_manage", "task_run"];
  let editorTransform: ((prefill: string) => string | undefined) | undefined;
  let promptAnswer: string | undefined;
  let interactTree: ((component: any) => void | Promise<void>) | undefined;
  let requestedRenders = 0;
  const theme = { style: (text: string) => text, fg: (_color: string, text: string) => text, bg: (_color: string, text: string) => text, bold: (text: string) => text } as unknown as Theme;
  const pi = {
    on: (name: string, handler: (...args: any[]) => any) => { handlers.set(name, handler); },
    registerTool: (definition: any) => tools.set(definition.name, definition),
    registerCommand: (name: string, definition: any) => commands.set(name, definition),
    registerShortcut: (key: string, definition: any) => shortcuts.set(key, definition),
    appendEntry: (customType: string, data: Envelope) => {
      if (appendFails) throw new Error("injected append failure");
      const entry = { type: "custom" as const, customType, data: structuredClone(data) };
      all.push(entry);
      if (branch !== all) branch.push(entry);
    },
    getAllTools: () => [{ name: "read", exposure: "direct", parameters: {}, description: "Read" }],
    getActiveTools: () => [...activeTools],
    setActiveTools: (names: string[]) => { activeTools.splice(0, activeTools.length, ...names); },
    sendMessage: (message: (typeof messages)[number]) => { messages.push(message); },
  } as unknown as ExtensionAPI;
  const sessionId = randomUUID();
  const ctx = {
    cwd: dir, mode: "tui", hasUI: true, isProjectTrusted: () => true,
    sessionManager: { getBranch: () => branch, getEntries: () => all, getSessionFile: () => join(dir, "session.jsonl"), getSessionId: () => sessionId },
    ui: {
      setWidget: (key: string, factory: any, options?: { placement?: string }) => {
        widgetCalls.push({ key, placement: options?.placement });
        if (factory === undefined) widgets.delete(key);
        else widgets.set(key, typeof factory === "function" ? factory({ terminal: { rows: 30 }, requestRender() { requestedRenders++; } }, theme) : factory);
      }, notify: (text: string) => { notifications.push(text); },
      editor: async (_title: string, prefill: string) => (editorTransform ? editorTransform(prefill) : undefined),
      custom: async (factory: any, options: any) => {
        let answer: string | undefined;
        const component = factory({ requestRender() {}, terminal: { rows: 24 } }, theme, {}, (value?: string) => { answer = value; });
        assert.ok(component.render(80).length);
        if (["Forced countdown duration", "Checkpoint time budget"].includes(options?.blocked?.message)) {
          if (promptAnswer === undefined) component.handleInput("\x1b");
          else { component.handleInput(promptAnswer); component.handleInput("\r"); }
          return answer;
        }
        if (interactTree) await interactTree(component);
        else component.handleInput("j");
        assert.ok(component.render(40).length);
      },
    },
    tools: [{ name: "read" }],
    executeTool: async () => {
      await assert.rejects(() => tools.get("task_manage").execute("concurrent", { action: "complete", checkpointId: "CP-1", summary: "尝试并发完成" }, undefined, undefined, ctx), /active work/);
      const event = { toolCallId: "root/0", parentToolCallId: "root", toolName: "read", input: {} };
      assert.equal(await handlers.get("tool_call")!(event, ctx), undefined);
      handlers.get("tool_result")!({ ...event }, ctx);
      handlers.get("tool_execution_end")!({ ...event, isError: false, durationMs: 1 }, ctx);
      return { result: { content: [{ type: "text", text: "ok" }], details: {} }, isError: false };
    },
  };
  taskbus(pi);
  return { dir, all, ctx, handlers, tools, commands, shortcuts, widgets, widgetCalls, messages, notifications, activeTools, answer: (value?: string) => { promptAnswer = value; }, edit: (fn?: (prefill: string) => string | undefined) => { editorTransform = fn; }, interact: (fn: typeof interactTree) => { interactTree = fn; }, renders: () => requestedRenders, setBranch: (value: typeof all) => { branch = value; }, fail: (value: boolean) => { appendFails = value; } };
}

test("resident task tree installs once above editor and refreshes from live state", async () => {
  const h = harness();
  try {
    h.handlers.get("session_start")!({}, h.ctx);
    const panel = h.widgets.get("taskbus");
    assert.equal(h.widgetCalls[0].placement, "aboveEditor");
    assert.match(panel.render(90).join("\n"), /No tasks yet/);
    await h.tools.get("task_manage").execute("create", { action: "task_create", pageId: "P-1", title: "可见任务", checkpoints: [{ title: "可见验收", budgetSeconds: 120 }] }, undefined, undefined, h.ctx);
    assert.equal(h.widgets.get("taskbus"), panel);
    assert.equal(h.widgetCalls.length, 1);
    assert.match(panel.render(90).join("\n"), /可见验收/);
    assert.ok(h.renders() > 1);
    h.handlers.get("session_shutdown")!({}, h.ctx);
    assert.equal(h.widgets.has("taskbus"), false);
  } finally { rmSync(h.dir, { recursive: true }); }
});

test("resident shortcuts move selection and fold without opening a dialog", async () => {
  const h = harness();
  try {
    h.handlers.get("session_start")!({}, h.ctx);
    await h.tools.get("task_manage").execute("create", { action: "task_create", pageId: "P-1", title: "快捷键任务", checkpoints: Array.from({ length: 20 }, (_, i) => ({ title: `验收 ${i}`, budgetSeconds: 120 })) }, undefined, undefined, h.ctx);
    const panel = h.widgets.get("taskbus");
    await h.shortcuts.get("alt+j").handler(h.ctx);
    assert.match(panel.render(90).join("\n"), />.*CP-1/);
    for (let i = 0; i < 15; i++) await h.shortcuts.get("alt+j").handler(h.ctx);
    assert.match(panel.render(90).join("\n"), />.*CP-16/);
    await h.shortcuts.get("alt+k").handler(h.ctx);
    assert.match(panel.render(90).join("\n"), />.*CP-15/);
    await h.shortcuts.get("alt+h").handler(h.ctx);
    await h.shortcuts.get("alt+h").handler(h.ctx);
    assert.equal(panel.render(90).join("\n").includes("CP-1"), false);
    await h.shortcuts.get("alt+l").handler(h.ctx);
    assert.match(panel.render(90).join("\n"), /CP-1/);
    assert.equal(h.widgetCalls.length, 1);
  } finally { rmSync(h.dir, { recursive: true }); }
});

test("navigating before initialization preserves the session's original config", () => {
  const h = harness();
  try {
    const log: Envelope[] = [];
    const seed = new TaskStore({ ...DEFAULT_CONFIG, decay: 0.91 }, (entry) => log.push(entry));
    seed.commit({ type: "initialized", config: { ...DEFAULT_CONFIG, decay: 0.91 } });
    h.all.push({ type: "custom", customType: ENTRY_TYPE, data: log[0] });
    h.handlers.get("session_start")!({}, h.ctx);
    h.setBranch([]);
    h.handlers.get("session_tree")!({}, h.ctx);
    const entry = h.all.findLast((entry) => entry.data.event.type === "initialized")!.data;
    assert.equal(entry.event.type, "initialized");
    if (entry.event.type === "initialized") assert.equal(entry.event.config.decay, 0.91);
  } finally { rmSync(h.dir, { recursive: true }); }
});

test("failed accounting remains inspectable and recovers before work resumes", async () => {
  const h = harness();
  try {
    h.handlers.get("session_start")!({}, h.ctx);
    await h.tools.get("task_manage").execute("manage", { action: "task_create", pageId: "P-1", title: "任务", checkpoints: [{ title: "验收", budgetSeconds: 120 }] }, undefined, undefined, h.ctx);
    const execute = h.ctx.executeTool;
    h.ctx.executeTool = async () => { h.fail(true); return execute(); };
    const outcome = await h.tools.get("task_run").execute("root", { taskId: "T-1", checkpointId: "CP-1", tool: "read", args: {} }, undefined, undefined, h.ctx);
    assert.equal(outcome.isError, true);
    await h.commands.get("taskbus").handler("", h.ctx);
    assert.throws(() => h.handlers.get("tool_call")!({ toolName: "read", toolCallId: "direct" }, h.ctx), /persistence error/);
    h.fail(false);
    await h.commands.get("taskbus").handler("recover", h.ctx);
    const store = TaskStore.restore(h.all.map((entry) => entry.data), DEFAULT_CONFIG, () => {});
    assert.equal(store.state.checkpoints["CP-1"].effort, 1);
    assert.equal(h.handlers.get("tool_call")!({ toolName: "task_manage", toolCallId: "inspect" }, h.ctx), undefined);
  } finally { rmSync(h.dir, { recursive: true }); }
});

test("management exposes pages, dependencies, ignore, refresh and actionable available blockers", async () => {
  const h = harness();
  try {
    h.handlers.get("session_start")!({}, h.ctx);
    const manage = (input: unknown) => h.tools.get("task_manage").execute("manage", input, undefined, undefined, h.ctx);
    const data = async (input: unknown) => (await manage(input)).details;
    await assert.rejects(() => manage({ action: "task_create", title: "Missing page", checkpoints: [] }), /pageId/);
    await manage({ action: "task_create", pageId: "P-1", title: "Source", checkpoints: [{ title: "source", budgetSeconds: 120 }] });
    const pages = await data({ action: "pages" }); assert.equal(pages[0].id, "P-1");
    await manage({ action: "page_create", title: "Second" });
    await manage({ action: "task_create", pageId: "P-2", title: "Consumer", dependencies: [{ id: "CP-1", kind: "strict" }], checkpoints: [{ title: "consume", budgetSeconds: 120, dependencies: [] }] });
    let work = await data({ action: "available", pageId: "P-2", includeBlocked: true });
    assert.equal(work[0].available, false); assert.match(work[0].blockers.join(" "), /strict CP-1/);
    await assert.rejects(() => manage({ action: "ignore", id: "CP-1", ignored: true, reason: "Try" }), /Strict/);
    await manage({ action: "complete", checkpointId: "CP-1", summary: "Verified" });
    work = await data({ action: "available", pageId: "P-2" }); assert.equal(work.length, 1);
    await manage({ action: "reopen", checkpointId: "CP-1", reason: "Review" });
    work = await data({ action: "available", pageId: "P-2", includeBlocked: true }); assert.match(work[0].blockers.join(" "), /dirty/);
    await manage({ action: "refresh", id: "T-2", dependencies: [], summary: "Independent now" });
    await manage({ action: "refresh", id: "CP-2", summary: "Reviewed checkpoint" });
    work = await data({ action: "available", pageId: "P-2" }); assert.equal(work.length, 1);
    const list = await data({ action: "list", pageId: "P-2" }); assert.equal(list.tasks.length, 1); assert.equal(list.tasks[0].pageId, "P-2");
    const panel = h.widgets.get("taskbus");
    await h.shortcuts.get("alt+shift+l").handler(h.ctx); assert.match(panel.render(120).join("\n"), /P-2 Second/);
    await h.shortcuts.get("alt+shift+h").handler(h.ctx); assert.match(panel.render(120).join("\n"), /P-1 Default/);
  } finally { rmSync(h.dir, { recursive: true }); }
});

test("both shortcuts control a blocked checkpoint; the active scheduler expires it and notifies the session", async ({ mock }) => {
  mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000 });
  const h = harness();
  try {
    h.handlers.get("session_start")!({}, h.ctx);
    const manage = async (input: unknown) => (await h.tools.get("task_manage").execute("manage", input, undefined, undefined, h.ctx)).details;
    await manage({ action: "task_create", pageId: "P-1", title: "Dependency", checkpoints: [
      { title: "Input", budgetSeconds: 20 },
      { title: "Blocked", budgetSeconds: 15, dependencies: [{ id: "CP-1", kind: "strict" }] },
    ] });
    await h.shortcuts.get("alt+j").handler(h.ctx);
    await h.shortcuts.get("alt+j").handler(h.ctx);
    const toggle = () => h.shortcuts.get("alt+t").handler(h.ctx);
    await toggle(); // Escape.
    assert.equal(h.messages.length, 0);
    h.answer("1.5");
    await toggle();
    assert.match(h.notifications.at(-1)!, /positive integer/);
    h.answer("2");
    await toggle();
    assert.match(h.messages.at(-1)!.content, /CP-2 set a 2s forced countdown.*resumes when the agent starts/);
    assert.match(h.widgets.get("taskbus").render(120).join("\n"), /blocked.*F:0\.0s \/ 15\.0s/);
    let item = (await manage({ action: "available", includeBlocked: true }))[1];
    assert.equal(item.available, false);
    assert.match(item.blockers.join(" "), /requires strict CP-1/);
    await toggle();
    assert.match(h.messages.at(-1)!.content, /CP-2 forced countdown cancelled/);

    h.interact(async (tree) => { tree.handleInput("t"); await Promise.resolve(); });
    await h.commands.get("taskbus").handler("", h.ctx);
    assert.match(h.messages.at(-1)!.content, /set a 2s forced countdown/);
    mock.timers.tick(5000);
    assert.match(h.widgets.get("taskbus").render(120).join("\n"), /F:0\.0s \/ 15\.0s/);
    h.handlers.get("agent_start")!({}, h.ctx);
    const rendersBeforeTick = h.renders();
    const revisionBeforeTick = h.all.length;
    const panelText = () => h.widgets.get("taskbus").render(120).join("\n");
    mock.timers.tick(99);
    assert.equal(h.renders(), rendersBeforeTick);
    mock.timers.tick(1);
    assert.equal(h.renders(), rendersBeforeTick + 1);
    assert.equal(h.all.length, revisionBeforeTick);
    assert.match(panelText(), /F:0\.1s \/ 15\.0s/);
    assert.match(panelText(), /Time 0\.1s \/ 35\.0s/);
    mock.timers.tick(1899);
    assert.match(panelText(), /F:2\.0s \/ 15\.0s/);
    mock.timers.tick(1);
    assert.match(h.messages.at(-1)!.content, /CP-2 timed out.*budget_extend.*0\.6\^\(t\/900\)/);
    assert.match(panelText(), /2\.0s \/ 15\.0s timed out/);
    assert.match(panelText(), /Time 2\.0s \/ 35\.0s/);
    await assert.rejects(() => manage({ action: "refresh", id: "CP-2", summary: "Try" }), /timed out/);
    await toggle();
    item = (await manage({ action: "available", includeBlocked: true }))[1];
    assert.equal(item.available, false);
    await manage({ action: "complete", checkpointId: "CP-1", summary: "Verified" });
    item = (await manage({ action: "available" }))[0];
    assert.equal(item.checkpointId, "CP-2");
    await toggle();
    assert.match(h.messages.at(-1)!.content, /CP-2 timed out/);
  } finally { h.handlers.get("session_shutdown")!({}, h.ctx); rmSync(h.dir, { recursive: true }); }
});

test("budget_extend resumes a timed-out checkpoint and shows its increased budget", async ({ mock }) => {
  mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000 });
  const h = harness();
  try {
    h.handlers.get("session_start")!({}, h.ctx);
    const manage = async (input: unknown) => (await h.tools.get("task_manage").execute("manage", input, undefined, undefined, h.ctx)).details;
    const run = () => h.tools.get("task_run").execute("root", { taskId: "T-1", checkpointId: "CP-1", tool: "read", args: {} }, undefined, undefined, h.ctx);
    await manage({ action: "task_create", pageId: "P-1", title: "Task", checkpoints: [{ title: "Work", budgetSeconds: 2 }] });
    h.handlers.get("agent_start")!({}, h.ctx);
    await run();
    mock.timers.tick(2000);
    await assert.rejects(run, /timed out.*budget_extend/);
    await assert.rejects(() => manage({ action: "budget_extend", checkpointId: "CP-1", budgetSeconds: 301 }), /max 300/);
    const result = await manage({ action: "budget_extend", checkpointId: "CP-1", budgetSeconds: 60 });
    assert.match(result.notices.join(" "), /additional budget.*confidence/);
    assert.deepEqual(result.ids, ["CP-1"]);
    const panel = h.widgets.get("taskbus");
    assert.match(panel.render(120).join("\n"), /2\.0s \/ 62\.0s.*pending/);
    mock.timers.tick(100);
    assert.match(panel.render(120).join("\n"), /2\.1s \/ 62\.0s.*pending/);
    h.handlers.get("agent_end")!({}, h.ctx);
    mock.timers.tick(60_000);
    assert.match(panel.render(120).join("\n"), /2\.1s \/ 62\.0s.*pending/);
    h.handlers.get("agent_start")!({}, h.ctx);
    assert.equal((await run()).isError, false);
    assert.equal(h.all.filter((entry) => entry.data.event.type === "budget_started").length, 1);
    const done = await manage({ action: "complete", checkpointId: "CP-1", summary: "Verified" });
    assert.equal(done.metrics.usedMs, 2100);
    assert.equal(done.metrics.totalMs, 2100);
    assert.match(panel.render(120).join("\n"), /2\.1s \/ 62\.0s.*done/);
    assert.match(panel.render(120).join("\n"), /Time 2\.1s \/ 2\.1s/);
  } finally { h.handlers.get("session_shutdown")!({}, h.ctx); rmSync(h.dir, { recursive: true }); }
});

test("first admitted gateway starts the budget and in-flight work is audited after timeout", async ({ mock }) => {
  mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000 });
  const h = harness();
  try {
    // Per-call reports keep the timing assertions below meaningful.
    mkdirSync(join(h.dir, ".pi"), { recursive: true });
    writeFileSync(join(h.dir, ".pi", "taskbus.json"), JSON.stringify({ countdownReports: 1 }));
    h.handlers.get("session_start")!({}, h.ctx);
    const manage = (input: unknown) => h.tools.get("task_manage").execute("manage", input, undefined, undefined, h.ctx);
    await assert.rejects(() => manage({ action: "task_create", pageId: "P-1", title: "Invalid", checkpoints: [{ title: "Missing budget" }] }), /budgetSeconds/);
    await manage({ action: "task_create", pageId: "P-1", title: "Work", checkpoints: [{ title: "Short", budgetSeconds: 2 }, { title: "Other", budgetSeconds: 9 }] });
    await h.shortcuts.get("alt+j").handler(h.ctx);
    await h.shortcuts.get("alt+j").handler(h.ctx);
    h.answer("12");
    await h.shortcuts.get("alt+t").handler(h.ctx);
    h.handlers.get("agent_start")!({}, h.ctx);
    mock.timers.tick(1000);
    h.ctx.executeTool = async () => {
      const first = { toolCallId: "root/0", parentToolCallId: "root", toolName: "read", input: {} };
      assert.equal(h.handlers.get("tool_call")!(first, h.ctx), undefined);
      // Unattributed execution ends no longer count toward interval reports.
      const beforeInvalid = h.messages.length;
      h.handlers.get("tool_execution_end")!({ toolCallId: "invalid", toolName: "unknown", isError: true }, h.ctx);
      assert.equal(h.messages.length, beforeInvalid);
      mock.timers.tick(2000);
      const second = { ...first, toolCallId: "root/1" };
      assert.match(h.handlers.get("tool_call")!(second, h.ctx).reason, /timed out/);
      h.handlers.get("tool_execution_end")!({ ...first, isError: false, durationMs: 2000 }, h.ctx);
      assert.match(h.messages.at(-1)!.content, /after read: CP-2 9s \(forced\)/);
      return { result: { content: [{ type: "text", text: "ok" }], details: {} }, isError: false };
    };
    let rootId = "";
    const run = (callId: string) => { rootId = callId; return h.tools.get("task_run").execute(callId, { taskId: "T-1", checkpointId: "CP-1", tool: "read", args: {} }, undefined, undefined, h.ctx); };
    assert.equal((await run("root")).isError, false);
    await assert.rejects(() => run("retry"), /timed out/);
    const replay = TaskStore.restore(h.all.map((entry) => entry.data), DEFAULT_CONFIG, () => {});
    assert.equal(replay.state.checkpoints["CP-1"].status, "timed_out");
    assert.equal(replay.state.checkpoints["CP-1"].effort, 1);
    assert.equal(replay.state.checkpoints["CP-1"].budgetDeadline, 4000);
    assert.equal(replay.history.filter((entry) => entry.event.type === "budget_started").length, 1);
  } finally { h.handlers.get("session_shutdown")!({}, h.ctx); rmSync(h.dir, { recursive: true }); }
});

test("the management tool enforces the configured session budget and tells the agent the limit", async () => {
  const h = harness();
  try {
    mkdirSync(join(h.dir, ".pi"));
    writeFileSync(join(h.dir, ".pi", "taskbus.json"), JSON.stringify({ maxBudgetSeconds: 360 }));
    h.handlers.get("session_start")!({}, h.ctx);
    const prompt = { systemPromptOptions: { sections: {} as Record<string, string> } };
    h.handlers.get("before_agent_start")!(prompt, h.ctx);
    assert.match(prompt.systemPromptOptions.sections.taskbus, /from 1 to 360/);
    const manage = (input: unknown) => h.tools.get("task_manage").execute("manage", input, undefined, undefined, h.ctx);
    const create = (budgetSeconds: number) => manage({ action: "task_create", pageId: "P-1", title: "Task", checkpoints: [{ title: "Work", budgetSeconds }] });
    await assert.rejects(() => create(361), /max 360/);
    await create(360);
    assert.equal((await manage({ action: "list" })).details.tasks[0].metrics.confidence, 1);
  } finally { h.handlers.get("session_shutdown")!({}, h.ctx); rmSync(h.dir, { recursive: true }); }
});

test("legacy checkpoints accept one-time budgets through the shortcut or management tool", async () => {
  const h = harness();
  try {
    h.all.push({ type: "custom", customType: ENTRY_TYPE, data: {
      version: 1, semantics: 2, revision: 1, timestamp: new Date().toISOString(), event: {
        type: "task_created", pageId: "P-1", title: "Old plan", checkpoints: ["Old one", "Old two"],
      },
    } });
    h.handlers.get("session_start")!({}, h.ctx);
    const manage = (input: unknown) => h.tools.get("task_manage").execute("manage", input, undefined, undefined, h.ctx);
    const run = () => h.tools.get("task_run").execute("root", { taskId: "T-1", checkpointId: "CP-1", tool: "read", args: {} }, undefined, undefined, h.ctx);
    const panel = h.widgets.get("taskbus");
    assert.match(panel.render(120).join("\n"), /—s/);
    await assert.rejects(run, /budget_set/);
    await h.shortcuts.get("alt+j").handler(h.ctx);
    h.answer("301");
    await h.shortcuts.get("alt+t").handler(h.ctx);
    assert.match(h.notifications.at(-1)!, /max 300/);
    h.answer("40");
    await h.shortcuts.get("alt+t").handler(h.ctx);
    assert.match(panel.render(120).join("\n"), /40\.0s/);
    assert.doesNotMatch(panel.render(120).join("\n"), /F:/);
    await manage({ action: "budget_set", checkpointId: "CP-2", budgetSeconds: 60 });
    await assert.rejects(() => manage({ action: "budget_set", checkpointId: "CP-2", budgetSeconds: 90 }), /already has/);
    assert.equal(h.all.filter((entry) => entry.data.event.type === "budget_started").length, 0);
    assert.equal((await run()).isError, false);
    assert.equal(h.all.filter((entry) => entry.data.event.type === "budget_started").length, 1);
  } finally { h.handlers.get("session_shutdown")!({}, h.ctx); rmSync(h.dir, { recursive: true }); }
});

test("agent idle time and time spent with the session closed do not consume budget", async ({ mock }) => {
  mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000 });
  const h = harness();
  try {
    h.handlers.get("session_start")!({}, h.ctx);
    await h.tools.get("task_manage").execute("manage", { action: "task_create", pageId: "P-1", title: "Work", checkpoints: [{ title: "Short", budgetSeconds: 2 }] }, undefined, undefined, h.ctx);
    h.handlers.get("agent_start")!({}, h.ctx);
    await h.tools.get("task_run").execute("root", { taskId: "T-1", checkpointId: "CP-1", tool: "read", args: {} }, undefined, undefined, h.ctx);
    mock.timers.tick(500);
    h.handlers.get("agent_end")!({}, h.ctx);
    const panelText = () => h.widgets.get("taskbus").render(120).join("\n");
    mock.timers.tick(3000);
    assert.match(panelText(), /0\.5s \/ 2\.0s.*pending/);
    h.handlers.get("session_shutdown")!({}, h.ctx);
    mock.timers.tick(3000);
    h.handlers.get("session_start")!({}, h.ctx);
    assert.match(panelText(), /0\.5s \/ 2\.0s.*pending/);
    assert.equal(h.messages.filter((message) => message.content.includes("timed out")).length, 0);
    h.handlers.get("agent_start")!({}, h.ctx);
    mock.timers.tick(1400); // The model can consume time without any tool call.
    assert.match(panelText(), /1\.9s \/ 2\.0s.*pending/);
    mock.timers.tick(100);
    assert.match(h.messages.at(-1)!.content, /CP-1 timed out/);
    h.handlers.get("agent_end")!({}, h.ctx);
    h.handlers.get("session_tree")!({}, h.ctx);
    assert.equal(h.messages.filter((message) => message.content.includes("timed out")).length, 1);
    assert.equal(h.all.filter((entry) => entry.data.event.type === "checkpoints_expired").length, 1);
  } finally { h.handlers.get("session_shutdown")!({}, h.ctx); rmSync(h.dir, { recursive: true }); }
});

test("running gateway reserves upstream evidence while unrelated pages remain writable", async () => {
  const h = harness();
  try {
    h.handlers.get("session_start")!({}, h.ctx);
    const manage = (input: unknown) => h.tools.get("task_manage").execute("manage", input, undefined, undefined, h.ctx);
    await manage({ action: "task_create", pageId: "P-1", title: "Source", checkpoints: [{ title: "source", budgetSeconds: 120 }] });
    await manage({ action: "complete", checkpointId: "CP-1", summary: "Verified" });
    await manage({ action: "task_create", pageId: "P-1", title: "Consumer", dependencies: [{ id: "T-1", kind: "strict" }], checkpoints: [{ title: "consume", budgetSeconds: 120 }] });
    h.ctx.executeTool = async () => {
      await assert.rejects(() => manage({ action: "reopen", checkpointId: "CP-1", reason: "Mutate source" }), /active work/);
      await manage({ action: "page_create", title: "Unrelated" });
      return { result: { content: [{ type: "text", text: "ok" }], details: {} }, isError: false };
    };
    await h.tools.get("task_run").execute("root", { taskId: "T-2", checkpointId: "CP-2", tool: "read", args: { path: "fixture" } }, undefined, undefined, h.ctx);
    await manage({ action: "reopen", checkpointId: "CP-1", reason: "Now safe" });
    const list = (await manage({ action: "list" })).details;
    assert.equal(list.tasks.find((item: any) => item.id === "T-2").state.dirty, true);
  } finally { rmSync(h.dir, { recursive: true }); }
});

test("taskbus off releases tools and gate and freezes countdowns; on restores everything", async () => {
  const h = harness();
  try {
    h.handlers.get("session_start")!({}, h.ctx);
    const manage = (input: unknown) => h.tools.get("task_manage").execute("manage", input, undefined, undefined, h.ctx);
    await manage({ action: "task_create", pageId: "P-1", title: "开关任务", checkpoints: [{ title: "验收", budgetSeconds: 120 }] });
    assert.ok(h.activeTools.includes("task_run"));
    await h.commands.get("taskbus").handler("off", h.ctx);
    assert.equal(h.activeTools.includes("task_manage"), false);
    assert.equal(h.activeTools.includes("task_run"), false);
    assert.equal(h.widgets.has("taskbus"), false);
    assert.match(h.notifications.at(-1)!, /disabled/);
    await assert.rejects(() => manage({ action: "list" }), /disabled/);
    assert.equal(h.handlers.get("tool_call")!({ toolName: "read", toolCallId: "direct" }, h.ctx), undefined);
    const prompt = { systemPromptOptions: { sections: {} as Record<string, string> } };
    h.handlers.get("before_agent_start")!(prompt, h.ctx);
    assert.match(prompt.systemPromptOptions.sections.taskbus, /Taskbus is off/);
    assert.ok(h.all.some((entry) => entry.data.event.type === "enabled_changed"));
    const replay = TaskStore.restore(h.all.map((entry) => entry.data), DEFAULT_CONFIG, () => {});
    assert.equal(replay.state.enabled, false);
    h.handlers.get("session_tree")!({}, h.ctx);
    assert.equal(h.widgets.has("taskbus"), false);
    await h.commands.get("taskbus").handler("on", h.ctx);
    assert.deepEqual(h.activeTools.filter((name) => name === "task_manage" || name === "task_run").sort(), ["task_manage", "task_run"]);
    assert.ok(h.widgets.has("taskbus"));
    const restoredPrompt = { systemPromptOptions: { sections: {} as Record<string, string> } };
    h.handlers.get("before_agent_start")!(restoredPrompt, h.ctx);
    assert.match(restoredPrompt.systemPromptOptions.sections.taskbus, /task_run/);
    await h.commands.get("taskbus").handler("on", h.ctx);
    assert.match(h.notifications.at(-1)!, /already enabled/);
  } finally { h.handlers.get("session_shutdown")!({}, h.ctx); rmSync(h.dir, { recursive: true }); }
});

test("disabling is rejected while a work call is active and succeeds after it finishes", async () => {
  const h = harness();
  try {
    h.handlers.get("session_start")!({}, h.ctx);
    h.handlers.get("agent_start")!({}, h.ctx);
    await h.tools.get("task_manage").execute("create", { action: "task_create", pageId: "P-1", title: "进行中", checkpoints: [{ title: "验收", budgetSeconds: 120 }] }, undefined, undefined, h.ctx);
    let release: (() => void) | undefined;
    h.ctx.executeTool = () => new Promise((resolve) => {
      release = () => resolve({ result: { content: [{ type: "text", text: "ok" }], details: {} }, isError: false });
    });
    const run = h.tools.get("task_run").execute("root", { taskId: "T-1", checkpointId: "CP-1", tool: "read", args: {} }, undefined, undefined, h.ctx);
    await h.commands.get("taskbus").handler("off", h.ctx);
    assert.match(h.notifications.at(-1)!, /active work/i);
    assert.equal(h.activeTools.includes("task_run"), true);
    assert.equal(h.widgets.has("taskbus"), true);
    release!();
    await run;
    await h.commands.get("taskbus").handler("off", h.ctx);
    assert.equal(h.activeTools.includes("task_run"), false);
    assert.equal(h.widgets.has("taskbus"), false);
  } finally { h.handlers.get("session_shutdown")!({}, h.ctx); rmSync(h.dir, { recursive: true }); }
});

test("/taskbus edit sends current and edited plan text to the agent", async () => {
  const h = harness();
  try {
    h.handlers.get("session_start")!({}, h.ctx);
    await h.tools.get("task_manage").execute("create", { action: "task_create", pageId: "P-1", title: "计划任务", checkpoints: [{ title: "验收", budgetSeconds: 120 }] }, undefined, undefined, h.ctx);
    // Cancelling the editor sends nothing.
    await h.commands.get("taskbus").handler("edit", h.ctx);
    assert.equal(h.messages.length, 0);
    h.edit((prefill) => `${prefill}\n- [T-9] 新任务 [pending 0/0]`);
    await h.commands.get("taskbus").handler("edit", h.ctx);
    const message = h.messages.at(-1)!;
    assert.equal(message.customType, "taskbus-plan");
    assert.equal(message.display, true);
    assert.match(message.content, /<current>/);
    assert.match(message.content, /<edited>/);
    assert.match(message.content, /计划任务/);
    assert.match(message.content, /T-9/);
    assert.match(message.content, /pageId P-1/);
    assert.match(message.content, /budgetSeconds/);
    assert.match(h.notifications.at(-1)!, /sent/i);
    // Unchanged text sends nothing.
    h.edit((prefill) => prefill);
    await h.commands.get("taskbus").handler("edit", h.ctx);
    assert.match(h.notifications.at(-1)!, /unchanged/i);
    assert.equal(h.messages.length, 1);
  } finally { h.handlers.get("session_shutdown")!({}, h.ctx); rmSync(h.dir, { recursive: true }); }
});

test("/taskbus edit --file prefills from disk and a disabled taskbus blocks editing", async () => {
  const h = harness();
  try {
    h.handlers.get("session_start")!({}, h.ctx);
    writeFileSync(join(h.dir, "plan.md"), "- [T-9] 来自文件 [pending 0/0]");
    h.edit((prefill) => `${prefill}\n- [T-8] 来自编辑 [pending 0/0]`);
    await h.commands.get("taskbus").handler("edit --file plan.md", h.ctx);
    assert.match(h.messages.at(-1)!.content, /来自文件/);
    assert.match(h.messages.at(-1)!.content, /来自编辑/);
    await h.commands.get("taskbus").handler("off", h.ctx);
    h.edit(() => "- [T-1] 改名 [pending]");
    await h.commands.get("taskbus").handler("edit", h.ctx);
    assert.match(h.notifications.at(-1)!, /disabled/);
    assert.equal(h.messages.length, 1);
  } finally { h.handlers.get("session_shutdown")!({}, h.ctx); rmSync(h.dir, { recursive: true }); }
});

test("/taskbus argument completions list subcommands and the --file switch", () => {
  const h = harness();
  try {
    h.handlers.get("session_start")!({}, h.ctx);
    const complete = (prefix: string) => { const items = h.commands.get("taskbus").getArgumentCompletions(prefix); return items === null ? null : items.map((item: { label: string }) => item.label); };
    assert.deepEqual(complete(""), ["on", "off", "edit", "hide", "show", "json", "history", "recover"]);
    assert.deepEqual(complete("o"), ["on", "off"]);
    assert.deepEqual(complete("edit"), ["edit"]);
    assert.deepEqual(complete("edit -"), ["--file <path>"]);
    assert.deepEqual(complete("edit "), ["--file <path>"]);
    assert.deepEqual(complete("edit --file plan.md"), null);
    assert.deepEqual(complete("json"), ["json"]);
    assert.deepEqual(complete("zzz"), null);
    // values replace the whole argument text
    assert.equal(h.commands.get("taskbus").getArgumentCompletions("o")[0].value, "on ");
  } finally { rmSync(h.dir, { recursive: true }); }
});

test("the on-state prompt section stays constant and metrics arrive as a hidden message", async () => {
  const h = harness();
  try {
    h.handlers.get("session_start")!({}, h.ctx);
    const manage = (input: unknown) => h.tools.get("task_manage").execute("manage", input, undefined, undefined, h.ctx);
    const promptOf = () => {
      const prompt = { systemPromptOptions: { sections: {} as Record<string, string> } };
      h.handlers.get("before_agent_start")!(prompt, h.ctx);
      return prompt.systemPromptOptions.sections.taskbus as string;
    };
    const before = promptOf();
    await manage({ action: "task_create", pageId: "P-1", title: "任务", checkpoints: [{ title: "验收", budgetSeconds: 60 }] });
    const after = promptOf();
    assert.equal(after, before, "section is byte-identical across state changes");
    const metricsMessages = h.messages.filter((m) => m.customType === "taskbus-countdown" && m.display === false && m.content.startsWith("Taskbus summary:"));
    assert.equal(metricsMessages.length, 2);
  } finally { h.handlers.get("session_shutdown")!({}, h.ctx); rmSync(h.dir, { recursive: true }); }
});

test("the system prompt adapts to time budgets being disabled", () => {
  const h = harness();
  try {
    mkdirSync(join(h.dir, ".pi"), { recursive: true });
    writeFileSync(join(h.dir, ".pi", "taskbus.json"), JSON.stringify({ budgetsEnabled: false }));
    h.handlers.get("session_start")!({}, h.ctx);
    const prompt = { systemPromptOptions: { sections: {} as Record<string, string> } };
    h.handlers.get("before_agent_start")!(prompt, h.ctx);
    const section = prompt.systemPromptOptions.sections.taskbus as string;
    assert.doesNotMatch(section, /Supply a budgetSeconds/);
    assert.match(section, /Time budgets are disabled for this session/);
    assert.match(section, /budget_set\/budget_extend are unavailable/);
    // The verify section still applies.
    assert.match(section, /Requirements \{tool/);
  } finally { h.handlers.get("session_shutdown")!({}, h.ctx); rmSync(h.dir, { recursive: true }); }
});

test("countdown reports follow threshold crossings when configured", async () => {
  mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000 });
  const h = harness();
  try {
    mkdirSync(join(h.dir, ".pi"), { recursive: true });
    writeFileSync(join(h.dir, ".pi", "taskbus.json"), JSON.stringify({ countdownReports: [30, 10] }));
    h.handlers.get("session_start")!({}, h.ctx);
    const manage = (input: unknown) => h.tools.get("task_manage").execute("manage", input, undefined, undefined, h.ctx);
    await manage({ action: "task_create", pageId: "P-1", title: "报告任务", checkpoints: [{ title: "验收", budgetSeconds: 100 }] });
    h.handlers.get("agent_start")!({}, h.ctx);
    h.ctx.executeTool = async () => {
      const event = { toolCallId: "leaf", parentToolCallId: rootId, toolName: "read", input: {} };
      h.handlers.get("tool_call")!(event, h.ctx);
      h.handlers.get("tool_result")!(event, h.ctx);
      h.handlers.get("tool_execution_end")!({ ...event, isError: false }, h.ctx);
      return { result: { content: [{ type: "text", text: "ok" }], details: {} }, isError: false };
    };
    let rootId = "";
    const run = (callId: string) => { rootId = callId; return h.tools.get("task_run").execute(callId, { taskId: "T-1", checkpointId: "CP-1", tool: "read", args: {} }, undefined, undefined, h.ctx); };
    const reports = () => h.messages.filter((m) => m.customType === "taskbus-countdown" && m.display === false).map((m) => m.content);
    await run("r1");
    assert.equal(reports().length, 1, "first sight after budget start");
    assert.match(reports()[0], /after read: CP-1 100s/);
    mock.timers.tick(20_000);
    await run("r2");
    assert.equal(reports().length, 1, "80% remaining stays silent");
    mock.timers.tick(50_000);
    await run("r3");
    assert.equal(reports().length, 2);
    assert.match(reports().at(-1)!, /CP-1 30s \(crossed 30%\)/);
    mock.timers.tick(5_000);
    await run("r4");
    assert.equal(reports().length, 2, "25% remaining stays silent");
    mock.timers.tick(15_000);
    await run("r5");
    assert.equal(reports().length, 3);
    assert.match(reports().at(-1)!, /crossed 10%/);
  } finally { h.handlers.get("session_shutdown")!({}, h.ctx); mock.timers.reset(); rmSync(h.dir, { recursive: true }); }
});

test("budget extensions report their allocation and restore threshold crossings", async () => {
  mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000 });
  const h = harness();
  try {
    mkdirSync(join(h.dir, ".pi"), { recursive: true });
    writeFileSync(join(h.dir, ".pi", "taskbus.json"), JSON.stringify({ countdownReports: [30, 10] }));
    h.handlers.get("session_start")!({}, h.ctx);
    const manage = (input: unknown) => h.tools.get("task_manage").execute("manage", input, undefined, undefined, h.ctx);
    await manage({ action: "task_create", pageId: "P-1", title: "扩展任务", checkpoints: [{ title: "验收", budgetSeconds: 100 }] });
    h.handlers.get("agent_start")!({}, h.ctx);
    h.ctx.executeTool = async () => {
      const event = { toolCallId: "leaf", parentToolCallId: "root", toolName: "read", input: {} };
      h.handlers.get("tool_call")!(event, h.ctx);
      h.handlers.get("tool_result")!(event, h.ctx);
      h.handlers.get("tool_execution_end")!({ ...event, isError: false }, h.ctx);
      return { result: { content: [{ type: "text", text: "ok" }], details: {} }, isError: false };
    };
    const run = (callId: string) => h.tools.get("task_run").execute(callId, { taskId: "T-1", checkpointId: "CP-1", tool: "read", args: {} }, undefined, undefined, h.ctx);
    const reports = () => h.messages.filter((m) => m.customType === "taskbus-countdown" && m.display === false).map((m) => m.content);
    await run("r1");
    assert.match(reports().at(-1)!, /CP-1 100s/);
    mock.timers.tick(71_000);
    await run("r2");
    assert.match(reports().at(-1)!, /CP-1 29s \(crossed 30%\)/);
    mock.timers.tick(30_000);
    await assert.rejects(() => run("r3"), /timed out/);
    await manage({ action: "budget_extend", checkpointId: "CP-1", budgetSeconds: 100 });
    mock.timers.tick(71_000);
    await run("r4");
    // The extension's fresh allocation is reported on sight, without a stale crossing note.
    assert.match(reports().at(-1)!, /CP-1 29s/);
    assert.doesNotMatch(reports().at(-1)!, /crossed/);
    mock.timers.tick(20_000);
    await run("r5");
    assert.match(reports().at(-1)!, /CP-1 9s \(crossed 10%\)/);
  } finally { h.handlers.get("session_shutdown")!({}, h.ctx); mock.timers.reset(); rmSync(h.dir, { recursive: true }); }
});

test("countdownReports interval summarizes every N attributed calls", async () => {
  mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000 });
  const h = harness();
  try {
    mkdirSync(join(h.dir, ".pi"), { recursive: true });
    writeFileSync(join(h.dir, ".pi", "taskbus.json"), JSON.stringify({ countdownReports: 2 }));
    h.handlers.get("session_start")!({}, h.ctx);
    const manage = (input: unknown) => h.tools.get("task_manage").execute("manage", input, undefined, undefined, h.ctx);
    await manage({ action: "task_create", pageId: "P-1", title: "间隔任务", checkpoints: [{ title: "验收", budgetSeconds: 300 }] });
    h.handlers.get("agent_start")!({}, h.ctx);
    h.ctx.executeTool = async () => {
      const event = { toolCallId: "leaf", parentToolCallId: rootId, toolName: "read", input: {} };
      h.handlers.get("tool_call")!(event, h.ctx);
      h.handlers.get("tool_result")!(event, h.ctx);
      h.handlers.get("tool_execution_end")!({ ...event, isError: false }, h.ctx);
      return { result: { content: [{ type: "text", text: "ok" }], details: {} }, isError: false };
    };
    let rootId = "";
    const run = (callId: string) => { rootId = callId; return h.tools.get("task_run").execute(callId, { taskId: "T-1", checkpointId: "CP-1", tool: "read", args: {} }, undefined, undefined, h.ctx); };
    const reports = () => h.messages.filter((m) => m.customType === "taskbus-countdown" && m.display === false);
    await run("r1");
    assert.equal(reports().length, 0, "first call only counts");
    await run("r2");
    assert.equal(reports().length, 1);
    assert.match(reports()[0].content, /CP-1 300s/);
    await run("r3");
    assert.equal(reports().length, 1);
    await run("r4");
    assert.equal(reports().length, 2);
    mock.timers.tick(5000);
    await run("r5");
    assert.equal(reports().length, 2);
  } finally { h.handlers.get("session_shutdown")!({}, h.ctx); mock.timers.reset(); rmSync(h.dir, { recursive: true }); }
});

test("disabling reports leaves only timeout notices", async () => {
  const h = harness();
  try {
    mkdirSync(join(h.dir, ".pi"), { recursive: true });
    writeFileSync(join(h.dir, ".pi", "taskbus.json"), JSON.stringify({ countdownReports: [] }));
    h.handlers.get("session_start")!({}, h.ctx);
    const manage = (input: unknown) => h.tools.get("task_manage").execute("manage", input, undefined, undefined, h.ctx);
    await manage({ action: "task_create", pageId: "P-1", title: "静默任务", checkpoints: [{ title: "验收", budgetSeconds: 100 }] });
    let rootId = "root";
    h.ctx.executeTool = async () => {
      const event = { toolCallId: "leaf", parentToolCallId: rootId, toolName: "read", input: {} };
      h.handlers.get("tool_call")!(event, h.ctx);
      h.handlers.get("tool_result")!(event, h.ctx);
      h.handlers.get("tool_execution_end")!({ ...event, isError: false }, h.ctx);
      return { result: { content: [{ type: "text", text: "ok" }], details: {} }, isError: false };
    };
    await h.tools.get("task_run").execute("root", { taskId: "T-1", checkpointId: "CP-1", tool: "read", args: {} }, undefined, undefined, h.ctx);
    assert.equal(h.messages.filter((m) => m.customType === "taskbus-countdown" && m.display === false).length, 0);
  } finally { h.handlers.get("session_shutdown")!({}, h.ctx); rmSync(h.dir, { recursive: true }); }
});

test("session_start never injects taskbus tools into restricted allowlists", async () => {
  const h = harness();
  try {
    h.activeTools.splice(0, h.activeTools.length, "read", "grep");
    h.handlers.get("session_start")!({}, h.ctx);
    assert.deepEqual(h.activeTools, ["read", "grep"]);
    assert.equal(h.handlers.get("tool_call")!({ toolCallId: "free", toolName: "read", input: {} }, h.ctx), undefined);
    h.setBranch([]);
    h.handlers.get("session_tree")!({}, h.ctx);
    assert.deepEqual(h.activeTools, ["read", "grep"]);
  } finally { h.handlers.get("session_shutdown")!({}, h.ctx); rmSync(h.dir, { recursive: true }); }
});

test("the gateway stands down when task_run is not declared to the session model", async () => {
  const h = harness();
  try {
    h.handlers.get("session_start")!({}, h.ctx);
    // Subagent-style allowlist: task_run absent from the active set.
    h.activeTools.splice(0, h.activeTools.length, "read", "grep");
    const event = { toolCallId: "free", toolName: "read", input: {} };
    assert.equal(h.handlers.get("tool_call")!(event, h.ctx), undefined);
    h.activeTools.push("task_run");
    assert.match(h.handlers.get("tool_call")!({ ...event, toolCallId: "gated" }, h.ctx)!.reason, /task_run/);
  } finally { h.handlers.get("session_shutdown")!({}, h.ctx); rmSync(h.dir, { recursive: true }); }
});

test("defaultEnabled false starts sessions disabled with a minimal agent notice", async () => {
  const h = harness();
  try {
    mkdirSync(join(h.dir, ".pi"), { recursive: true });
    writeFileSync(join(h.dir, ".pi", "taskbus.json"), JSON.stringify({ defaultEnabled: false }));
    h.handlers.get("session_start")!({}, h.ctx);
    assert.equal(h.widgets.has("taskbus"), false);
    assert.equal(h.activeTools.includes("task_run"), false);
    const event = { toolCallId: "free", toolName: "read", input: {} };
    assert.equal(h.handlers.get("tool_call")!(event, h.ctx), undefined);
    const prompt = { systemPromptOptions: { sections: {} as Record<string, string> } };
    h.handlers.get("before_agent_start")!(prompt, h.ctx);
    assert.match(prompt.systemPromptOptions.sections.taskbus, /Taskbus is off/);
    // Enabling at runtime restores everything without restarting.
    h.setBranch([]);
    h.handlers.get("session_tree")!({}, h.ctx);
    await h.commands.get("taskbus").handler("on", h.ctx);
    assert.ok(h.widgets.has("taskbus"));
    assert.ok(h.activeTools.includes("task_run"));
  } finally { h.handlers.get("session_shutdown")!({}, h.ctx); rmSync(h.dir, { recursive: true }); }
});

test("replaying a default-disabled journal keeps the disabled start state", () => {
  const log: Envelope[] = [];
  const store = new TaskStore({ ...DEFAULT_CONFIG, defaultEnabled: false }, (entry) => log.push(structuredClone(entry)));
  store.commit({ type: "initialized", config: { ...DEFAULT_CONFIG, defaultEnabled: false } });
  const restored = TaskStore.restore(log, DEFAULT_CONFIG, () => {});
  assert.equal(restored.state.enabled, false);
  // Legacy journals keep the enabled start.
  const legacy = JSON.parse(JSON.stringify(DEFAULT_CONFIG)) as Record<string, unknown>;
  delete legacy.defaultEnabled;
  const oldLog: Envelope[] = [];
  const oldStore = new TaskStore(DEFAULT_CONFIG, (entry) => oldLog.push(structuredClone(entry)));
  oldStore.commit({ type: "initialized", config: legacy as never });
  assert.equal(TaskStore.restore(oldLog, DEFAULT_CONFIG, () => {}).state.enabled, undefined);
});

test("prepareArguments repairs common shape mistakes before validation", () => {
  const h = harness();
  try {
    h.handlers.get("session_start")!({}, h.ctx);
    const manage = h.tools.get("task_manage").prepareArguments.bind(h.tools.get("task_manage"));
    // String budgetSeconds coerce at the top level, in checkpoints and in split parts.
    const repaired = manage({ action: "task_create", pageId: "P-1", title: "修复", checkpoints: [{ title: "a", budgetSeconds: "120" }] }) as { budgetSeconds?: unknown; checkpoints: { budgetSeconds?: unknown }[] };
    assert.equal(repaired.checkpoints[0].budgetSeconds, 120);
    const parts = manage({ action: "checkpoint_split", checkpointId: "CP-1", parts: [{ title: "a", budgetSeconds: " 60 " }, { title: "b", budgetSeconds: 30 }] }) as { parts: { budgetSeconds?: unknown }[] };
    assert.equal(parts.parts[0].budgetSeconds, 60);
    assert.equal(parts.parts[1].budgetSeconds, 30);
    // Ambiguous or semantic mistakes pass through untouched.
    assert.equal((manage({ action: "task_create", pageId: "P-1", title: "x", checkpoints: [{ title: "a", budgetSeconds: "120s" }] }) as { checkpoints: { budgetSeconds: unknown }[] }).checkpoints[0].budgetSeconds, "120s");
    assert.equal((manage({ action: "complete", checkpointId: "CP-1", summary: "ok" }) as { checkpointId: unknown }).checkpointId, "CP-1");
    // task_run parses stringified args objects; anything else passes through.
    const run = h.tools.get("task_run").prepareArguments.bind(h.tools.get("task_run"));
    // The stringified-args repair only fires for a double-nested envelope (outer lacks routing fields).
    const nested = run({ args: { taskId: "T-1", checkpointId: "CP-1", tool: "read", args: '{"path":"a.ts"}' } }) as { taskId?: string; args: { path: string } };
    assert.deepEqual(nested.args, { path: "a.ts" });
    assert.equal(nested.taskId, "T-1");
    // A legitimate outer call with stringified args passes through for normal validation.
    const passthrough = run({ taskId: "T-1", checkpointId: "CP-1", tool: "read", args: '{"path":"a.ts"}' }) as { args: unknown };
    assert.equal(passthrough.args, '{"path":"a.ts"}', "outer routing fields suppress the parse");
    const intact = JSON.stringify(run({ taskId: "T-1", checkpointId: "CP-1", tool: "read", args: { path: "a.ts" } }));
    assert.equal(intact, JSON.stringify({ taskId: "T-1", checkpointId: "CP-1", tool: "read", args: { path: "a.ts" } }));
    assert.equal((run({ taskId: "T-1", checkpointId: "CP-1", tool: "read", args: "[1]" }) as { args: unknown }).args, "[1]");
  } finally { rmSync(h.dir, { recursive: true }); }
});

test("/taskbus hide visually hides the tree while tracking continues", async () => {
  const h = harness();
  try {
    h.handlers.get("session_start")!({}, h.ctx);
    const manage = (input: unknown) => h.tools.get("task_manage").execute("manage", input, undefined, undefined, h.ctx);
    await manage({ action: "task_create", pageId: "P-1", title: "隐藏任务", checkpoints: [{ title: "验收", budgetSeconds: 120 }] });
    assert.ok(h.widgets.has("taskbus"));
    await h.commands.get("taskbus").handler("hide", h.ctx);
    assert.equal(h.widgets.has("taskbus"), false);
    assert.match(h.notifications.at(-1)!, /hidden/);
    // The gateway keeps enforcing attribution while hidden.
    assert.match(h.handlers.get("tool_call")!({ toolName: "read", toolCallId: "direct" }, h.ctx)!.reason, /task_run/);
    // Tracking and state changes keep working and persist.
    await manage({ action: "checkpoint_add", taskId: "T-1", title: "追加", budgetSeconds: 60 });
    const replay = TaskStore.restore(h.all.map((entry) => entry.data), DEFAULT_CONFIG, () => {});
    assert.equal(replay.state.panelHidden, true);
    h.handlers.get("session_tree")!({}, h.ctx);
    assert.equal(h.widgets.has("taskbus"), false);
    // Shortcuts ignore input while hidden.
    await h.shortcuts.get("alt+j").handler(h.ctx);
    assert.match(h.notifications.at(-1)!, /hidden|already|隐藏|追加|shortcuts/);
    // show restores.
    await h.commands.get("taskbus").handler("show", h.ctx);
    assert.ok(h.widgets.has("taskbus"));
    // off+on respects the hidden state.
    await h.commands.get("taskbus").handler("hide", h.ctx);
    await h.commands.get("taskbus").handler("off", h.ctx);
    await h.commands.get("taskbus").handler("on", h.ctx);
    assert.equal(h.widgets.has("taskbus"), false);
    await h.commands.get("taskbus").handler("show", h.ctx);
    assert.ok(h.widgets.has("taskbus"));
    await h.commands.get("taskbus").handler("hide", h.ctx);
    await h.commands.get("taskbus").handler("hide", h.ctx);
    assert.match(h.notifications.at(-1)!, /already hidden/);
  } finally { h.handlers.get("session_shutdown")!({}, h.ctx); rmSync(h.dir, { recursive: true }); }
});
