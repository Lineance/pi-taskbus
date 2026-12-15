import { CONFIG_DIR_NAME, getAgentDir, truncateHead, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type, type Static } from "typebox";
import { Check } from "typebox/value";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { WorkRecovery } from "./recovery.ts";
import { serializePageTree } from "./serialize.ts";
import { createRunRenderers } from "./renderers.ts";
import { createManageRenderers } from "./manage-renderers.ts";
import { Attribution } from "./attribution.ts";
import { DEFAULT_CONFIG, MAX_BUDGET_SECONDS, loadConfig } from "./config.ts";
import { TaskStore, assertMutationSafe, checkpointChanges, countdownDeadline, countdownNow, secondsRemaining, validateBudgetSeconds, nodeState, availableWork, metrics, type Event } from "./model.ts";
import { TIMER_TICK_MS, CountdownPrompt, TaskPanelComponent, TaskTreeComponent, newViewState, navigateTree, selectedPage, switchPage, overlayHeight, safeText, treeRows } from "./view.ts";
import type { AutocompleteItem } from "@earendil-works/pi-tui";

export const ENTRY_TYPE = "pi-taskbus.event.v1";
const MANAGEMENT = new Set(["task_manage"]);
const string = () => Type.String({ minLength: 1, maxLength: 8000 });
const id = () => Type.String({ minLength: 1 });
const DependencySchema = Type.Object({ id: id(), kind: Type.Union([Type.Literal("strict"), Type.Literal("soft")]) });
const Dependencies = () => Type.Array(DependencySchema, { maxItems: 1000 });
const BudgetSchema = Type.Integer({ minimum: 1, maximum: MAX_BUDGET_SECONDS, description: "Positive whole seconds, capped by the session's maxBudgetSeconds (default 300)" });
const VerifySchema = Type.Object({
  tool: Type.String({ minLength: 1, maxLength: 100 }),
  contains: Type.Optional(Type.String({ minLength: 1, maxLength: 200, description: "substring required in the call's argument summary" })),
  minCalls: Type.Optional(Type.Integer({ minimum: 1 })),
  expectSuccess: Type.Optional(Type.Boolean()),
});
const Verify = Type.Union([VerifySchema, Type.Array(VerifySchema, { maxItems: 10 })]);
// budgetSeconds is optional at the schema boundary; the model layer enforces it per session config.
const checkpointFields = { title: string(), budgetSeconds: Type.Optional(BudgetSchema), dependencies: Type.Optional(Dependencies()), requirements: Type.Optional(Verify) };
const CheckpointSchema = Type.Object(checkpointFields);
const PartSchema = Type.Object({ ...checkpointFields, share: Type.Optional(Type.Number({ exclusiveMinimum: 0 })) });
const ActionSchema = Type.Union([
  Type.Object({ action: Type.Literal("list"), taskId: Type.Optional(id()), pageId: Type.Optional(id()) }),
  Type.Object({ action: Type.Literal("available"), taskId: Type.Optional(id()), pageId: Type.Optional(id()), includeBlocked: Type.Optional(Type.Boolean()) }),
  Type.Object({ action: Type.Literal("pages") }),
  Type.Object({ action: Type.Literal("page_create"), title: string() }),
  Type.Object({ action: Type.Literal("history"), id: Type.Optional(id()), limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })) }),
  Type.Object({ action: Type.Literal("tools"), query: Type.Optional(Type.String()) }),
  Type.Object({ action: Type.Literal("task_create"), title: string(), parentId: Type.Optional(id()), pageId: Type.Optional(id()), dependencies: Type.Optional(Dependencies()), requirements: Type.Optional(Verify), checkpoints: Type.Array(CheckpointSchema, { maxItems: 100 }) }),
  Type.Object({ action: Type.Literal("checkpoint_add"), taskId: id(), ...checkpointFields }),
  Type.Object({ action: Type.Literal("budget_set"), checkpointId: id(), budgetSeconds: BudgetSchema }),
  Type.Object({ action: Type.Literal("budget_extend"), checkpointId: id(), budgetSeconds: BudgetSchema }),
  Type.Object({ action: Type.Literal("ignore"), id: id(), ignored: Type.Boolean(), reason: string() }),
  Type.Object({ action: Type.Literal("dependencies"), id: id(), dependencies: Dependencies(), reason: string() }),
  Type.Object({ action: Type.Literal("requirements"), id: id(), requirements: Verify, reason: string() }),
  Type.Object({ action: Type.Literal("refresh"), id: id(), summary: string(), dependencies: Type.Optional(Dependencies()), outcome: Type.Optional(Type.Union([Type.Literal("keep"), Type.Literal("reopen")])) }),
  Type.Object({ action: Type.Literal("rename"), id: id(), title: string() }),
  Type.Object({ action: Type.Literal("complete"), checkpointId: id(), summary: string() }),
  Type.Object({ action: Type.Literal("reopen"), checkpointId: id(), reason: string() }),
  Type.Object({ action: Type.Literal("checkpoint_split"), checkpointId: id(), parts: Type.Array(PartSchema, { minItems: 2, maxItems: 100 }) }),
  Type.Object({ action: Type.Literal("task_split"), taskId: id(), groups: Type.Array(Type.Object({ title: string(), checkpointIds: Type.Array(id(), { maxItems: 1000 }), dependencies: Type.Optional(Dependencies()), requirements: Type.Optional(Verify) }), { minItems: 2, maxItems: 100 }) }),
]);
// Keep an object schema at the provider boundary, then validate each action before mutation.
const ManagementSchema = Type.Object({
  action: Type.Union(["list", "available", "pages", "page_create", "history", "tools", "task_create", "checkpoint_add", "budget_set", "budget_extend", "ignore", "dependencies", "requirements", "refresh", "rename", "complete", "reopen", "checkpoint_split", "task_split"].map((value) => Type.Literal(value))),
  taskId: Type.Optional(id()), checkpointId: Type.Optional(id()), id: Type.Optional(id()), pageId: Type.Optional(id()),
  title: Type.Optional(string()), budgetSeconds: Type.Optional(BudgetSchema), parentId: Type.Optional(id()), query: Type.Optional(Type.String()),
  dependencies: Type.Optional(Dependencies()), ignored: Type.Optional(Type.Boolean()), includeBlocked: Type.Optional(Type.Boolean()),
  requirements: Type.Optional(Verify),
  outcome: Type.Optional(Type.Union([Type.Literal("keep"), Type.Literal("reopen")])),
  checkpoints: Type.Optional(Type.Array(CheckpointSchema, { maxItems: 100 })),
  summary: Type.Optional(string()), reason: Type.Optional(string()),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
  parts: Type.Optional(Type.Array(PartSchema, { minItems: 2, maxItems: 100 })),
  groups: Type.Optional(Type.Array(Type.Object({ title: string(), checkpointIds: Type.Array(id(), { maxItems: 1000 }), dependencies: Type.Optional(Dependencies()) }), { minItems: 2, maxItems: 100 })),
});
const RunSchema = Type.Object({
  taskId: id(), checkpointId: id(), tool: Type.String({ minLength: 1 }),
  args: Type.Record(Type.String(), Type.Unknown()),
});

/** Unambiguous shape repairs applied before schema validation; anything ambiguous passes through. */
function coerceNumericStrings(input: unknown): unknown {
  if (typeof input !== "object" || input === null || Array.isArray(input)) return input;
  const value = input as Record<string, unknown>;
  const next = { ...value };
  const numeric = (field: unknown): unknown => (typeof field === "string" && /^\s*\d+\s*$/.test(field) ? Number(field.trim()) : field);
  if (typeof value.budgetSeconds === "string") next.budgetSeconds = numeric(value.budgetSeconds);
  for (const key of ["checkpoints", "parts", "groups"] as const) {
    if (Array.isArray(value[key])) next[key] = (value[key] as unknown[]).map((item) => coerceNumericStrings(item));
  }
  return next;
}
function jsonResult(data: unknown) {
  const output = truncateHead(JSON.stringify(data, null, 2), { maxBytes: 40_000, maxLines: 1000 });
  return { content: [{ type: "text" as const, text: output.content + (output.truncated ? "\n[Output truncated; narrow the query using taskId or limit]" : "") }], details: data };
}

export default function taskbus(pi: ExtensionAPI): void {
  let store: TaskStore | undefined;
  let failure: string | undefined;
  let recovery: WorkRecovery | undefined;
  let view = newViewState();
  let changed: (() => void) | undefined;
  let updatePanel: (() => void) | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let agentRunning = false;
  const attribution = new Attribution(MANAGEMENT);
  const isEnabled = (): boolean => store?.state.enabled !== false;
  const panelVisible = (): boolean => isEnabled() && store?.state.panelHidden !== true;
  const persist = (entry: Parameters<ExtensionAPI["appendEntry"]>[1]) => pi.appendEntry(ENTRY_TYPE, entry);
  function ready(): TaskStore {
    if (failure) throw new Error(`Taskbus initialization or persistence error: ${failure}`);
    if (!store) throw new Error("Taskbus is waiting for session initialization");
    if (!isEnabled()) throw new Error("Taskbus is disabled; the user can re-enable it with /taskbus on");
    return store;
  }
  /** Keep task_manage and task_run declared exactly when the session has taskbus enabled. */
  const TASKBUS_TOOLS = ["task_manage", "task_run"];
  /** Persisted via tools_released so a restored session can re-declare what Taskbus removed. */
  function syncToolVisibility(ctx: ExtensionContext): void {
    const active = pi.getActiveTools();
    const released = store?.state.releasedTools ?? [];
    if (isEnabled()) {
      // First declaration after a default-disabled start (enabled explicitly true, nothing yet managed):
      // declare the taskbus tools. Sessions that are enabled because they never opted out (subagent
      // allowlists, tool-restricted hosts) are left untouched.
      const firstDeclaration = store?.state.enabled === true && store?.state.releasedTools === undefined;
      const toRestore = firstDeclaration
        ? TASKBUS_TOOLS.filter((name) => !active.includes(name))
        : released.filter((name) => !active.includes(name));
      if (toRestore.length) {
        pi.setActiveTools([...active, ...toRestore]);
        if (ctx?.mode === "tui") ctx?.ui.notify(`Taskbus re-declared: ${toRestore.join(", ")}`, "info");
      }
      if (store && store.state.releasedTools?.length) store.commit({ type: "tools_released", tools: [] });
      return;
    }
    if (TASKBUS_TOOLS.every((name) => !active.includes(name))) return;
    const removed = TASKBUS_TOOLS.filter((name) => active.includes(name));
    pi.setActiveTools(active.filter((name) => !TASKBUS_TOOLS.includes(name)));
    store?.commit({ type: "tools_released", tools: removed });
  }
  function refresh(ctx: ExtensionContext): void {
    changed?.();
    if (ctx.mode !== "tui") return;
    if (!panelVisible()) {
      if (updatePanel) { ctx.ui.setWidget("taskbus", undefined); updatePanel = undefined; }
      return;
    }
    if (!updatePanel) {
      ctx.ui.setWidget("taskbus", (tui, theme) => {
        const panel = new TaskPanelComponent({
          state: () => store?.state,
          activeTasks: () => [...new Set(attribution.activeTasks())],
          failure: () => failure,
          history: () => store?.history ?? [],
        }, view, theme, () => tui.terminal.rows);
        updatePanel = () => { panel.invalidate(); tui.requestRender(); };
        return panel;
      }, { placement: "aboveEditor" });
    }
    updatePanel?.();
  }
  /** Last reported remaining share per checkpoint; memory-only, reset on session restore. */
  const reportedShares = new Map<string, number>();
  let callsSinceReport = 0;
  function countdownReport(toolName: string, now: number, attributed: boolean): void {
    if (!store || failure || !isEnabled()) return;
    const setting = store.state.config.countdownReports;
    const timerNow = countdownNow(store.state, now);
    const running = Object.values(store.state.checkpoints).filter((checkpoint) => countdownDeadline(checkpoint) !== undefined);
    if (!running.length) return;
    if (typeof setting === "number") {
      // Interval mode: summarize every N attributed calls with running countdowns.
      if (!attributed) return;
      callsSinceReport++;
      if (callsSinceReport < setting) return;
      callsSinceReport = 0;
      const parts = running.map((checkpoint) => `${checkpoint.id} ${secondsRemaining(countdownDeadline(checkpoint)!, timerNow)}s${checkpoint.forcedCountdown ? " (forced)" : ""}`);
      pi.sendMessage({ customType: "taskbus-countdown", content: `Taskbus countdowns after ${toolName}: ${parts.join(", ")}`, display: false }, { triggerTurn: false });
      return;
    }
    if (!setting.length) return;
    // Threshold mode: report the first sight after a restore or budget start, then level crossings.
    const parts: string[] = [];
    for (const checkpoint of running) {
      const deadline = countdownDeadline(checkpoint)!;
      const total = checkpoint.forcedCountdown?.seconds ?? (checkpoint.budgetSeconds !== undefined ? checkpoint.budgetSeconds + (checkpoint.extraBudgetSeconds ?? 0) : undefined);
      const remaining = secondsRemaining(deadline, timerNow);
      const share = total !== undefined && total > 0 ? remaining / total : 1;
      const last = reportedShares.get(checkpoint.id);
      const crossed = last === undefined ? [] : setting.filter((level) => share <= level / 100 && last > level / 100);
      if (last !== undefined && !crossed.length) continue;
      const note = crossed.length ? ` (crossed ${crossed.map((level) => `${level}%`).join(", ")})` : "";
      parts.push(`${checkpoint.id} ${remaining}s${checkpoint.forcedCountdown ? " (forced)" : ""}${note}`);
      reportedShares.set(checkpoint.id, share);
    }
    if (!parts.length) return;
    pi.sendMessage({ customType: "taskbus-countdown", content: `Taskbus countdowns after ${toolName}: ${parts.join(", ")}`, display: false }, { triggerTurn: false });
  }
  function trackingFailed(ctx: ExtensionContext, error: unknown): void {
    failure = (error as Error).message;
    clearTimeout(timer);
    if (ctx.hasUI) ctx.ui.notify(`Taskbus: ${safeText(failure)}`, "error");
    refresh(ctx);
  }
  function announceCountdown(content: string): void {
    pi.sendMessage({ customType: "taskbus-countdown", content: `Taskbus: ${content}`, display: true }, { triggerTurn: false });
  }
  function announceTimeout(ids: string[]): void {
    announceCountdown(`${ids.join(", ")} timed out. Use task_manage budget_extend with checkpointId and budgetSeconds to resume; adding t seconds multiplies that checkpoint's confidence by 0.6^(t/900). The user can also start a forced countdown. Prerequisites still apply.`);
  }
  function expire(ctx: ExtensionContext, now = Date.now()): void {
    if (!store || failure || !isEnabled()) return;
    try {
      const ids = store.expire(now);
      if (ids.length) {
        announceTimeout(ids);
        refresh(ctx);
      }
    } catch (error) { trackingFailed(ctx, error); }
  }
  function schedule(ctx: ExtensionContext): void {
    clearTimeout(timer);
    if (!store || failure || !isEnabled() || store.state.countdownsPausedAt !== undefined) return;
    let next = Infinity;
    for (const checkpoint of Object.values(store.state.checkpoints)) next = Math.min(next, countdownDeadline(checkpoint) ?? Infinity);
    if (!Number.isFinite(next)) return;
    const delay = Math.max(1, Math.min(next - Date.now(), ctx.mode === "tui" ? TIMER_TICK_MS : 2_147_483_647));
    timer = setTimeout(() => { expire(ctx); refresh(ctx); schedule(ctx); }, delay);
    timer.unref();
  }
  function updateCountdownClock(ctx: ExtensionContext, running: boolean, now = Date.now()): void {
    if (!store || failure || !isEnabled()) return;
    const paused = store.state.countdownsPausedAt !== undefined;
    try {
      if (running && paused) store.commit({ type: "countdowns_resumed" }, now);
      if (!running && !paused) {
        expire(ctx, now);
        if (failure) return;
        store.commit({ type: "countdowns_paused" }, now);
      }
      schedule(ctx);
      refresh(ctx);
    } catch (error) { trackingFailed(ctx, error); }
  }
  function restore(ctx: ExtensionContext): void {
    clearTimeout(timer);
    attribution.clear();
    reportedShares.clear();
    callsSinceReport = 0;
    failure = undefined;
    let lastRecordedAt = NaN;
    try {
      const entries = ctx.sessionManager.getBranch().filter((entry) => entry.type === "custom" && entry.customType === ENTRY_TYPE).map((entry) => entry.type === "custom" ? entry.data : undefined);
      if (entries.length) store = TaskStore.restore(entries, DEFAULT_CONFIG, persist);
      else {
        const original = ctx.sessionManager.getEntries().find((entry) => entry.type === "custom" && entry.customType === ENTRY_TYPE && (entry.data as { event?: Event })?.event?.type === "initialized");
        const originalEvent = original?.type === "custom" ? (original.data as { event: Event }).event : undefined;
        const config = originalEvent?.type === "initialized" ? originalEvent.config : loadConfig(getAgentDir(), ctx.cwd, CONFIG_DIR_NAME, ctx.isProjectTrusted());
        store = new TaskStore(config, persist);
        store.commit({ type: "initialized", config });
      }
      const sessionKey = createHash("sha256").update(ctx.sessionManager.getSessionFile() ?? ctx.sessionManager.getSessionId()).digest("hex");
      recovery = new WorkRecovery(join(getAgentDir(), "taskbus-recovery", `${sessionKey}.json`));
      lastRecordedAt = Date.parse(store.history.at(-1)?.timestamp ?? "");
      recovery.recover(store);
    } catch (error) { trackingFailed(ctx, error); }
    // A legacy or interrupted session has no idle marker; pause at its last recorded activity.
    updateCountdownClock(ctx, false, Number.isFinite(lastRecordedAt) ? Math.min(lastRecordedAt, Date.now()) : Date.now());
    if (agentRunning) updateCountdownClock(ctx, true);
    syncToolVisibility(ctx);
    refresh(ctx);
  }
  pi.on("session_start", (_event, ctx) => { agentRunning = false; view = newViewState(); restore(ctx); });
  pi.on("session_tree", (_event, ctx) => restore(ctx));
  pi.on("agent_start", (_event, ctx) => { agentRunning = true; updateCountdownClock(ctx, true); });
  pi.on("agent_end", (_event, ctx) => { agentRunning = false; updateCountdownClock(ctx, false); });
  pi.on("session_shutdown", (_event, ctx) => {
    agentRunning = false;
    updateCountdownClock(ctx, false);
    clearTimeout(timer);
    store = undefined;
    attribution.clear();
    changed = undefined;
    updatePanel = undefined;
    if (ctx.mode === "tui") ctx.ui.setWidget("taskbus", undefined);
  });

  pi.on("tool_call", (event, ctx) => {
    if (!isEnabled()) return;
    // Subagent sessions with restricted tool allowlists never declare task_run;
    // stand the gateway down there instead of bricking their tools.
    if (!pi.getActiveTools().includes("task_run")) return;
    expire(ctx);
    const reason = attribution.gate(event, ready().state);
    if (reason) return { block: true, reason };
  });
  pi.on("tool_result", (event) => { attribution.executed(event.toolCallId); });
  pi.on("tool_execution_end", (event, ctx) => {
    const now = Date.now();
    expire(ctx, now);
    const record = attribution.end(event.toolCallId, event.isError, event.durationMs);
    if (record) {
      try {
        if (!store || !recovery) throw new Error("Work recovery journal is not ready");
        const notices = recovery.record(store, { type: "work_recorded", ...record });
        attribution.notify(event.toolCallId, notices);
        refresh(ctx);
      } catch (error) {
        trackingFailed(ctx, error);
        attribution.notify(event.toolCallId, [`Taskbus tracking failed: ${failure}. Run /taskbus recover after fixing the persistence issue.`]);
      }
    }
    if (!store || failure) return;
    if (!isEnabled()) return;
    // Pi delivers these after the turn's tool results, preserving tool-call message order.
    countdownReport(event.toolName, now, record !== undefined);
  });
  pi.on("before_agent_start", (event) => {
    if (!isEnabled()) {
      event.systemPromptOptions.sections["taskbus"] = "Taskbus is off: work tools run unrestricted; /taskbus on re-enables planning and attribution.";
      return;
    }
    if (!pi.getActiveTools().includes("task_run")) {
      // Restricted subagent session: the gateway is stood down, so skip attribution guidance and metrics.
      return;
    }
    const current = ready();
    // Metrics live in a display:false message instead of the system section so the section stays byte-identical across turns (prompt-cache friendly).
    pi.sendMessage({ customType: "taskbus-countdown", content: `Taskbus summary: ${JSON.stringify(metrics(current.state))}`, display: false }, { triggerTurn: false });
    event.systemPromptOptions.sections["taskbus"] = [
      "<taskbus>",
      "Work runs only through task_run({taskId, checkpointId, tool, args}) on a leaf task's pending checkpoint; plan with task_manage first and pass args in the target tool's own schema (task_manage tools(query) lists schemas and guidelines).",
      "Top-level task_create requires pageId; child tasks inherit their parent's page.",
      "Prerequisites gate execution: strict must be cleanly certainly done, soft cleanly done; dirty nodes require refresh before dependents can run. Use available(includeBlocked:true) for actionable blockers.",
      ...(current.state.config.budgetsEnabled === false ? [
        "Time budgets are disabled for this session: checkpoints are created without budgetSeconds, no countdowns or timeouts are scheduled, and budget_set/budget_extend are unavailable. Confidence still decays with counted work, and a user-forced countdown (t / Alt+t) still applies where it is set.",
      ] : [
        `Supply a budgetSeconds from 1 to ${current.state.config.maxBudgetSeconds} for each new checkpoint, split part, or legacy budget_set. Choose a smaller scope or split the work if it needs more time. The first admitted task_run starts the initial budget. Initial budget allocation leaves confidence unchanged. After timeout, budget_extend(checkpointId,budgetSeconds) allocates an additional 1–${current.state.config.maxBudgetSeconds}s and multiplies confidence by 0.6^(added seconds/900). Countdowns consume time during agent runs, including model requests and tool calls, and pause while idle. Users can also set a forced countdown with t / Alt+t. Prerequisites still apply.`,
      ]),
      "Complete checkpoints with a result summary. Confidence falls with counted work; act on split reminders.",
      "Requirements {tool, contains?, minCalls?, expectSuccess?} gate completion on the attributed call log; set them at creation or with the requirements action; if rejected, run the matching work via task_run. Declare requirements only for objective acceptance commands or required reading.",
      "Submit task mutations and task_run in separate rounds and wait for returned IDs. Subagent delegations count once; nested calls inherit attribution automatically.",
      "</taskbus>",
    ].join("\n");
  });

  pi.registerTool({
    name: "task_manage", label: "Taskbus Manage", parameters: ManagementSchema,
    description: "Manage a paged task forest. Inspect: pages(), list(taskId?,pageId?), available(pageId?,taskId?,includeBlocked?), history(id?,limit?), tools(query?). Mutate: page_create(title); task_create(title,pageId for top-level,parentId?,dependencies?,checkpoints:[{title,budgetSeconds,dependencies?}]); checkpoint_add(taskId,title,budgetSeconds,dependencies?); budget_set(checkpointId,budgetSeconds) fills a missing legacy budget once; budget_extend(checkpointId,budgetSeconds) starts t additional seconds after timeout and multiplies confidence by 0.6^(t/900); rename(id,title); complete(checkpointId,summary); reopen(checkpointId,reason); ignore(id,ignored:boolean,reason); dependencies(id,dependencies,reason); refresh(id,summary,dependencies?,outcome?:keep|reopen); checkpoint_split(checkpointId,parts:[{title,budgetSeconds,share?,dependencies?}]); task_split(taskId,groups:[{title,checkpointIds,dependencies?}]). Each budgetSeconds is a positive integer within the session's maxBudgetSeconds (default 300). Dependencies are [{id,kind:strict|soft}]. Splits require 2+ parts/groups, all shares or none. Refresh atomically reviews/replaces edges; done checkpoints require explicit keep/reopen. Tasks and checkpoints accept optional requirements: [{tool, contains?, minCalls?, expectSuccess?}] over the attributed call log, set at creation or with the requirements action; gated completions are rejected until the matching work runs through task_run. Never delete nodes; inspect available blockers to plan recovery.",
    promptSnippet: "Create and manage task trees, checkpoints, splits and execution history",
    prepareArguments(args) { return coerceNumericStrings(args) as Static<typeof ManagementSchema>; },
    promptGuidelines: ["Use task_manage to create a leaf task and checkpoints before executing work through task_run. Provide a result summary when using task_manage complete."],
    executionMode: "sequential",
    async execute(_callId, input, _signal, _onUpdate, ctx) {
      const params: unknown = input;
      if (!Check(ActionSchema, params)) throw new Error("task_manage arguments do not match the action; see the tool description for required fields, including budgetSeconds when creating checkpoints");
      expire(ctx);
      const current = ready();
      if (params.action === "pages") return jsonResult(current.state.pages);
      if (params.action === "available") {
        if (params.pageId && !current.state.pages.some((page) => page.id === params.pageId)) throw new Error("Unknown pageId");
        return jsonResult(availableWork(current.state, params, attribution.activeTasks()));
      }
      if (params.action === "list") {
        if (params.pageId && !current.state.pages.some((page) => page.id === params.pageId)) throw new Error("Unknown pageId");
        const taskIds: string[] = [];
        const stack = params.taskId ? [params.taskId] : current.state.roots.filter((id) => !params.pageId || current.state.pageByTask[id] === params.pageId);
        while (stack.length) {
          const taskId = stack.pop()!;
          const task = current.state.tasks[taskId];
          if (!task) throw new Error(`Task ${taskId} was not found`);
          if (params.pageId && current.state.pageByTask[taskId] !== params.pageId) continue;
          taskIds.push(taskId);
          if (task.kind === "branch") stack.push(...task.childIds);
        }
        return jsonResult({ revision: current.state.revision, config: current.state.config, pages: current.state.pages, archived: Object.values(current.state.checkpoints).filter((cp) => cp.status === "archived" && (!params.taskId || taskIds.includes(cp.taskId)) && (!params.pageId || current.state.pageByTask[cp.taskId] === params.pageId)), tasks: taskIds.map((taskId) => {
          const task = current.state.tasks[taskId];
          return { ...task, pageId: current.state.pageByTask[taskId], state: nodeState(current.state, taskId), metrics: metrics(current.state, taskId), ...(task.kind === "leaf" ? { checkpoints: task.checkpointIds.map((id) => ({ ...current.state.checkpoints[id], state: nodeState(current.state, id) })) } : {}) };
        }) });
      }
      if (params.action === "history") {
        const history = current.history.filter((entry) => !params.id || JSON.stringify(entry.event).includes(`"${params.id}"`)).slice(-(params.limit ?? 20));
        return jsonResult(history);
      }
      if (params.action === "tools") {
        const query = params.query?.toLowerCase() ?? "";
        return jsonResult(pi.getAllTools().filter((tool) => !MANAGEMENT.has(tool.name) && tool.name !== "task_run" && `${tool.name} ${tool.description}`.toLowerCase().includes(query)).map((tool) => ({
          name: tool.name, description: tool.description, parameters: tool.parameters, exposure: tool.exposure, promptGuidelines: tool.promptGuidelines,
          callable: ctx.tools.some((item) => item.name === tool.name),
          guidance: tool.exposure === "model-only" ? "model-only tools require a dedicated adapter" : "Call through task_run; direct tools must remain active",
        })));
      }
      const budgetsOn = current.state.config.budgetsEnabled !== false;
      if (budgetsOn && (params.action === "task_create" || params.action === "checkpoint_add" || params.action === "checkpoint_split")) {
        const specs: { budgetSeconds?: unknown }[] = params.action === "task_create" ? params.checkpoints ?? []
          : params.action === "checkpoint_add" ? [params]
          : (params as { parts?: { budgetSeconds?: unknown }[] }).parts ?? [];
        for (const spec of specs) {
          if (spec.budgetSeconds === undefined) throw new Error("budgetSeconds is required (a positive integer within the session max) unless the session disables time budgets");
        }
      }
      let change: Event;
      switch (params.action) {
        case "page_create": change = { type: "page_created", title: params.title }; break;
        case "ignore": change = { type: "ignore_changed", id: params.id, ignored: params.ignored, reason: params.reason }; break;
        case "dependencies": change = { type: "dependencies_changed", id: params.id, dependencies: params.dependencies, reason: params.reason }; break;
        case "requirements": change = { type: "requirements_changed", id: params.id, requirements: params.requirements, reason: params.reason }; break;
        case "refresh": change = { type: "node_refreshed", id: params.id, summary: params.summary, dependencies: params.dependencies, outcome: params.outcome }; break;
        case "task_create": change = { type: "task_created", ...params }; break;
        case "checkpoint_add": change = { type: "checkpoint_added", ...params }; break;
        case "budget_set": change = { type: "checkpoint_budget_set", id: params.checkpointId, budgetSeconds: params.budgetSeconds }; break;
        case "budget_extend": change = { type: "checkpoint_budget_extended", id: params.checkpointId, budgetSeconds: params.budgetSeconds }; break;
        case "rename": change = { type: "renamed", ...params }; break;
        case "complete": change = { type: "checkpoint_completed", id: params.checkpointId, summary: params.summary }; break;
        case "reopen": change = { type: "checkpoint_reopened", id: params.checkpointId, reason: params.reason }; break;
        case "checkpoint_split": change = { type: "checkpoint_split", id: params.checkpointId, parts: params.parts }; break;
        case "task_split": change = { type: "task_split", ...params }; break;
      }
      assertMutationSafe(current.state, change, attribution.activeTasks(), current.history);
      const result = current.commit(change);
      // A fresh extension reports its new allocation on sight again.
      if (params.action === "budget_extend") reportedShares.delete(params.checkpointId);
      expire(ctx);
      schedule(ctx);
      refresh(ctx);
      const payload: Record<string, unknown> = { revision: current.state.revision, ids: result.ids, notices: result.notices, metrics: metrics(current.state) };
      if (params.action === "complete") {
        // Sessions without recorded file changes keep the original result shape.
        const changes = checkpointChanges(current.history, current.state, { checkpointId: params.checkpointId });
        if (changes.length) payload.changes = changes;
      }
      return jsonResult(payload);
    },
    ...createManageRenderers(),
  });

  pi.registerTool({
    name: "task_run", label: "Taskbus Run", parameters: RunSchema,
    description: "Execute a work tool under a pending checkpoint of a leaf task. Requires taskId, checkpointId, tool and original tool args. Use task_manage tools to inspect schemas. Tracks nested calls, effort and granularity confidence.",
    prepareArguments(args) {
      const input = (args ?? {}) as { args?: unknown };
      // Repair client-side double nesting: the entire input landed under args.
      // Only unpack when the outer call lacks routing fields and the inner object is complete;
      // otherwise leave it for normal validation (a real delegate-style call keeps its shape).
      const nested = input.args;
      const outer = input as { taskId?: unknown; checkpointId?: unknown; tool?: unknown };
      if (nested && typeof nested === "object" && !Array.isArray(nested) && outer.taskId === undefined && outer.tool === undefined) {
        const inner = nested as { taskId?: unknown; tool?: unknown; args?: unknown };
        const innerComplete = typeof inner.taskId === "string" && typeof inner.tool === "string" && inner.args !== undefined;
        if (innerComplete) {
          const stringified = (nested as { args?: unknown }).args;
          if (typeof stringified === "string") {
            try {
              const parsed: unknown = JSON.parse(stringified);
              if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) return { ...nested, args: parsed } as Static<typeof RunSchema>;
            } catch { /* validation reports the original shape */ }
          }
          return nested as Static<typeof RunSchema>;
        }
      }
      if (typeof input.args === "string" && outer.taskId === undefined && outer.tool === undefined) {
        try {
          const parsed: unknown = JSON.parse(input.args);
          if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) return { ...(args as object), args: parsed } as Static<typeof RunSchema>;
        } catch { /* validation reports the original shape */ }
      }
      return args as Static<typeof RunSchema>;
    },
    promptSnippet: "Enforce task/checkpoint attribution for work tools",
    exposure: "model-only",
    reachesTools: () => "all",
    prepareLoadout(loadout) {
      return {
        hiddenDeclarations: loadout.declared.filter((tool) => tool.name !== "task_run" && !MANAGEMENT.has(tool.name)).map((tool) => tool.name),
      };
    },
    async execute(callId, params, signal, onUpdate, ctx) {
      if (MANAGEMENT.has(params.tool) || params.tool === "task_run") throw new Error("Call task management tools directly");
      const tool = pi.getAllTools().find((item) => item.name === params.tool);
      if (!ctx.tools.some((item) => item.name === params.tool)) {
        throw new Error(tool?.exposure === "model-only"
          ? `${params.tool} is model-only; a dedicated adapter is required to execute it through task_run`
          : `${params.tool} is not callable through task_run; inspect task_manage tools and enable the tool or MCP server`);
      }
      const now = Date.now();
      expire(ctx, now);
      const current = ready();
      attribution.begin(callId, params, current.state, now);
      try {
        const checkpoint = current.state.checkpoints[params.checkpointId];
        if (checkpoint.budgetSeconds !== undefined && checkpoint.budgetDeadline === undefined) {
          try { current.commit({ type: "budget_started", id: checkpoint.id }, now); }
          catch (error) { trackingFailed(ctx, error); throw error; }
          reportedShares.delete(params.checkpointId);
          schedule(ctx);
        }
        refresh(ctx);
        const outcome = await ctx.executeTool(params.tool, params.args, { signal, onUpdate });
        const audit = attribution.finish(callId);
        const notices = [...audit.notices, ...(failure ? [`Taskbus tracking error: ${failure}`] : [])];
        return {
          ...outcome.result,
          content: [...outcome.result.content, ...(notices.length ? [{ type: "text" as const, text: `\n[Taskbus]\n${notices.join("\n")}` }] : [])],
          details: { taskbus: { taskId: params.taskId, checkpointId: params.checkpointId, records: audit.records, notices }, original: outcome.result.details },
          isError: outcome.isError || Boolean(failure),
          // Pi automatically aggregates nested usage onto task_run.
          usage: undefined,
        };
      } finally {
        attribution.finish(callId);
        refresh(ctx);
      }
    },
    ...createRunRenderers(),
  });

  let promptingCountdown = false;
  async function toggleCountdown(checkpointId: string | undefined, ctx: ExtensionContext): Promise<void> {
    if (promptingCountdown) return;
    try {
      const now = Date.now();
      expire(ctx, now);
      const current = ready();
      const checkpoint = checkpointId ? current.state.checkpoints[checkpointId] : undefined;
      const needsBudget = checkpoint?.budgetSeconds === undefined;
      if (!checkpoint || checkpoint.status === "archived" || (checkpoint.status === "done" && !needsBudget)) {
        ctx.ui.notify("Select an unfinished, timed-out, or budgetless checkpoint", "info");
        return;
      }
      if (checkpoint.forcedCountdown) {
        current.commit({ type: "forced_countdown_cancelled", id: checkpoint.id }, now);
        announceCountdown(`${checkpoint.id} forced countdown cancelled.`);
        if (current.state.checkpoints[checkpoint.id].status === "timed_out") announceTimeout([checkpoint.id]);
      } else {
        promptingCountdown = true;
        let answer: string | undefined;
        try {
          answer = await ctx.ui.custom<string | undefined>((tui, theme, _keys, done) =>
            new CountdownPrompt(checkpoint.id, theme, () => tui.requestRender(), done, needsBudget ? current.state.config.maxBudgetSeconds : undefined),
          { overlay: true, overlayOptions: { width: 50, anchor: "center" }, blocked: { kind: "question", message: needsBudget ? "Checkpoint time budget" : "Forced countdown duration" } });
        } finally { promptingCountdown = false; }
        if (answer === undefined || store !== current) return;
        const seconds = validateBudgetSeconds(/^\d+$/.test(answer.trim()) ? Number(answer) : NaN, needsBudget ? current.state.config.maxBudgetSeconds : MAX_BUDGET_SECONDS);
        const confirmedAt = Date.now();
        expire(ctx, confirmedAt);
        const target = ready();
        if (needsBudget) {
          const change: Event = { type: "checkpoint_budget_set", id: checkpoint.id, budgetSeconds: seconds };
          assertMutationSafe(target.state, change, attribution.activeTasks());
          target.commit(change, confirmedAt);
          ctx.ui.notify(`${checkpoint.id} time budget set to ${seconds}s`, "info");
        } else {
          reportedShares.delete(checkpoint.id);
          target.commit({ type: "forced_countdown_started", id: checkpoint.id, seconds }, confirmedAt);
          announceCountdown(`${checkpoint.id} set a ${seconds}s forced countdown. ${target.state.countdownsPausedAt === undefined ? "Countdown started." : "Countdown resumes when the agent starts."} Prerequisites still apply.`);
        }
      }
      schedule(ctx);
      refresh(ctx);
    } catch (error) { ctx.ui.notify(`Taskbus: ${safeText((error as Error).message)}`, "warning"); }
  }

  pi.registerShortcut("alt+t", { description: "Set a missing checkpoint budget or toggle its forced countdown", handler: async (ctx) => {
    if (ctx.mode !== "tui" || !store || !panelVisible()) return;
    const selected = treeRows(store.state, { ...view, query: "" }).find((row) => row.id === view.selectedId && row.kind === "checkpoint");
    await toggleCountdown(selected?.id, ctx);
  } });

  for (const [key, action, description] of [
    ["alt+j", "down", "Move down in the resident task tree"], ["alt+k", "up", "Move up in the resident task tree"],
    ["alt+h", "left", "Fold a resident task tree node"], ["alt+l", "right", "Unfold a resident task tree node"],
  ] as const) {
    pi.registerShortcut(key, { description, handler: async (ctx) => {
      if (ctx.mode !== "tui" || !store || !panelVisible()) return;
      navigateTree(store.state, view, action);
      refresh(ctx);
    } });
  }

  for (const [key, delta] of [["alt+shift+h", -1], ["alt+shift+l", 1]] as const) {
    pi.registerShortcut(key, { description: "Switch taskbus page", handler: async (ctx) => {
      if (ctx.mode !== "tui" || !store || !panelVisible()) return;
      switchPage(store.state, view, delta); refresh(ctx);
    } });
  }

  async function editPlan(args: string, ctx: ExtensionContext): Promise<void> {
    try {
      if (ctx.mode !== "tui" || !ctx.hasUI) { ctx.ui.notify("The task plan editor requires TUI mode", "warning"); return; }
      if (failure) { ctx.ui.notify(`Taskbus: ${safeText(failure)}`, "error"); return; }
      if (!store) { ctx.ui.notify("Taskbus is waiting for initialization", "warning"); return; }
      if (!isEnabled()) { ctx.ui.notify("Taskbus is disabled; run /taskbus on before editing the plan", "warning"); return; }
      const baseline = store;
      const pageId = selectedPage(baseline.state, view);
      const current = serializePageTree(baseline.state, pageId, Date.now(), baseline.history);
      const file = args.match(/--file\s+(.+)/)?.[1]?.trim().replace(/^"(.*)"$/, "$1");
      const prefill = file ? readFileSync(isAbsolute(file) ? file : join(ctx.cwd, file), "utf8") : current;
      const edited = await ctx.ui.editor("Taskbus — edit the task plan; Esc cancels", prefill);
      if (edited === undefined) return;
      if (store !== baseline) { ctx.ui.notify("The session changed while editing; the plan was not sent", "warning"); return; }
      if (edited.trim() === prefill.trim()) { ctx.ui.notify("Taskbus plan unchanged; nothing sent", "info"); return; }
      const budgetNote = baseline.state.config.budgetsEnabled === false
        ? "Budgets are disabled for this session: create checkpoints without budgetSeconds."
        : `Every new checkpoint needs budgetSeconds (1 to ${baseline.state.config.maxBudgetSeconds}); inline numbers like 120s in the plan are hints for that value.`;
      const content = [
        `Apply my edited task plan to Taskbus page ${pageId} using task_manage actions, then reply with a short summary of what you applied.`,
        "",
        "Current tree:",
        "<current>",
        current,
        "</current>",
        "",
        "Edited plan:",
        "<edited>",
        edited,
        "</edited>",
        "",
        "Reconciliation rules:",
        "- Lines kept as-is: leave those nodes alone.",
        "- A line whose [ID] remains but whose title changed: rename that ID.",
        "- A removed line: ignore that node with ignored=true and a short reason; nodes are never deleted, and ignored nodes never satisfy prerequisites.",
        `- A new line without an [ID]: create it. Top-level task_create requires pageId ${pageId}; child tasks inherit their parent's page. ${budgetNote}`,
        "- Regrouped or moved content: use checkpoint_split/task_split; deps: hints map to the dependencies action.",
        "- Acceptance hints like (requirements: npm test) on existing IDs: set them with the requirements action, an empty list clears them; on new lines pass requirements at creation.",
        "- Do not invent unrelated work, complete or reopen anything on your own, and prefer the least destructive action that matches the edit.",
      ].join("\n");
      pi.sendMessage({ customType: "taskbus-plan", content, display: true }, { triggerTurn: true });
      ctx.ui.notify("Plan sent; the agent will reconcile the task tree", "info");
    } catch (error) { ctx.ui.notify(`Taskbus: ${safeText((error as Error).message)}`, "warning"); }
  }

  function togglePanel(hidden: boolean, ctx: ExtensionContext): void {
    try {
      if (failure) { ctx.ui.notify(`Taskbus: ${safeText(failure)}`, "error"); return; }
      if (!store) { ctx.ui.notify("Taskbus is waiting for initialization", "warning"); return; }
      const current = store.state.panelHidden === true;
      if (current === hidden) { ctx.ui.notify(hidden ? "The task tree is already hidden" : "The task tree is already visible", "info"); return; }
      store.commit({ type: "panel_changed", hidden }, Date.now());
      refresh(ctx);
      ctx.ui.notify(hidden ? "Task tree hidden; Taskbus keeps tracking. /taskbus show restores it." : "Task tree visible again.", "info");
    } catch (error) { ctx.ui.notify(`Taskbus: ${safeText((error as Error).message)}`, "warning"); }
  }

  async function toggleEnabled(enabled: boolean, ctx: ExtensionContext): Promise<void> {
    try {
      if (failure) { ctx.ui.notify(`Taskbus: ${safeText(failure)}`, "error"); return; }
      if (!store) { ctx.ui.notify("Taskbus is waiting for initialization", "warning"); return; }
      if (!enabled && attribution.activeTasks().length) { ctx.ui.notify("Wait for active work calls to finish before disabling Taskbus", "warning"); return; }
      if (isEnabled() === enabled) { ctx.ui.notify(enabled ? "Taskbus is already enabled" : "Taskbus is already disabled", "info"); return; }
      const now = Date.now();
      // Disabling freezes running countdowns; enabling resumes them with the next agent run.
      if (!enabled && store.state.countdownsPausedAt === undefined) store.commit({ type: "countdowns_paused" }, now);
      store.commit({ type: "enabled_changed", enabled }, now);
      syncToolVisibility(ctx);
      if (enabled && agentRunning) updateCountdownClock(ctx, true);
      schedule(ctx);
      refresh(ctx);
      ctx.ui.notify(enabled
        ? "Taskbus enabled; task_manage and task_run are declared to the model again"
        : "Taskbus disabled; work tools are released, the tree is hidden and countdowns are frozen. Use /taskbus on to re-enable.", "info");
    } catch (error) { ctx.ui.notify(`Taskbus: ${safeText((error as Error).message)}`, "warning"); }
  }

const TASKBUS_SUBCOMMANDS: AutocompleteItem[] = [
  { value: "on ", label: "on", description: "Enable Taskbus; declare its tools and restore the tree" },
  { value: "off ", label: "off", description: "Disable Taskbus; release tools, hide the tree, freeze timers" },
  { value: "edit ", label: "edit", description: "Edit the current page's plan as text" },
  { value: "hide ", label: "hide", description: "Hide the resident tree; Taskbus keeps tracking" },
  { value: "show ", label: "show", description: "Show the resident tree again" },
  { value: "json ", label: "json", description: "Inspect task state as JSON" },
  { value: "history ", label: "history", description: "Show recent task events" },
  { value: "recover ", label: "recover", description: "Retry pending work accounting" },
];
function taskbusArgumentCompletions(prefix: string): AutocompleteItem[] | null {
  const text = prefix.trimStart();
  if (!text.includes(" ")) {
    const items = TASKBUS_SUBCOMMANDS.filter((item) => item.label.startsWith(text));
    return items.length ? items : null;
  }
  // Inside "edit ": surface the --file flag contextually, never as a sibling action.
  if (text.startsWith("edit")) {
    const rest = text.slice("edit".length);
    return rest.trim() === "" || rest === " -" ? [{ value: "edit --file ", label: "--file <path>", description: "Pre-fill the plan editor from a file" }] : null;
  }
  return null;
}

  pi.registerCommand("taskbus", {
    description: "Open the task tree (jk move, hl fold/unfold, t timer, Esc close); /taskbus on|off toggles Taskbus, hide|show toggles the resident tree; edit [--file path] opens the plan in an editor; json or history inspects data",
    getArgumentCompletions: taskbusArgumentCompletions,
    handler: async (args, ctx) => {
      const sub = args.trim();
      if (sub === "on" || sub === "off") { await toggleEnabled(sub === "on", ctx); return; }
      if (sub === "hide" || sub === "show") { togglePanel(sub === "hide", ctx); return; }
      if (sub === "edit" || sub.startsWith("edit ")) { await editPlan(sub, ctx); return; }
      if (sub === "recover") {
        if (attribution.activeTasks().length) { ctx.ui.notify("Wait for active work calls to finish before retrying recovery", "warning"); return; }
        restore(ctx);
        if (!failure) ctx.ui.notify("Taskbus work accounting recovered", "info");
        return;
      }
      expire(ctx);
      const current = store;
      if (!current) { ctx.ui.notify(`Taskbus: ${safeText(failure ?? "Waiting for initialization")}`, "error"); return; }
      if (args.trim() === "json" || args.trim() === "history") {
        const data = args.trim() === "json" ? current.state : current.history.slice(-20);
        pi.sendMessage({ customType: "taskbus-inspect", content: JSON.stringify(data, null, 2), display: true }, { triggerTurn: false });
        return;
      }
      if (ctx.mode !== "tui") { ctx.ui.notify("The full task tree requires TUI mode; use /taskbus json to inspect data", "warning"); return; }
      try {
        await ctx.ui.custom<void>((tui, theme, _keys, done) => {
          changed = () => tui.requestRender();
          return new TaskTreeComponent({ state: () => store?.state ?? current.state, history: () => store?.history ?? current.history }, view, theme,
            () => { tui.requestRender(); updatePanel?.(); }, () => overlayHeight(tui.terminal.rows), () => done(),
            (id) => { void toggleCountdown(id, ctx); });
        }, { overlay: true, overlayOptions: { width: "95%", anchor: "center", margin: 1 } });
      } finally { changed = undefined; updatePanel?.(); }
    },
  });
}
