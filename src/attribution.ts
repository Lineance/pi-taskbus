import { validateTarget, type State } from "./model.ts";

export interface Binding { taskId: string; checkpointId: string }
export interface CallEvent { toolCallId: string; toolName: string; parentToolCallId?: string; input?: unknown }
const DETAIL_LIMIT = 200;
/** Argument summary used for requirement matching; JSON keeps values searchable verbatim. */
function summarizeInput(input: unknown): string {
  if (input === undefined || input === null) return "";
  let text: string;
  try { text = JSON.stringify(input) ?? ""; }
  catch { return ""; }
  return text.length > DETAIL_LIMIT ? text.slice(0, DETAIL_LIMIT) : text;
}
/** File paths of mutating calls; reads and other tools intentionally stay out of the change set. */
function extractFiles(toolName: string, input: unknown): string[] | undefined {
  if (toolName !== "edit" && toolName !== "write") return undefined;
  const value = (input as { path?: unknown } | null | undefined)?.path;
  return typeof value === "string" && value.trim() ? [value.trim()] : undefined;
}
/** Added/removed line counts for mutating calls; shared prefix/suffix lines are not double-counted. */
function lineCounts(toolName: string, input: unknown): { added: number; removed: number } | undefined {
  if (toolName !== "edit" && toolName !== "write") return undefined;
  const value = input as { content?: unknown; edits?: unknown; oldText?: unknown; newText?: unknown } | null | undefined;
  let added = 0, removed = 0;
  const pair = (oldText: unknown, newText: unknown): void => {
    if (typeof oldText !== "string" || typeof newText !== "string") return;
    const oldLines = oldText.split("\n"), newLines = newText.split("\n");
    let start = 0;
    while (start < oldLines.length && start < newLines.length && oldLines[start] === newLines[start]) start++;
    let endOld = oldLines.length - 1, endNew = newLines.length - 1;
    while (endOld >= start && endNew >= start && oldLines[endOld] === newLines[endNew]) { endOld--; endNew--; }
    if (endNew >= start) added += endNew - start + 1;
    if (endOld >= start) removed += endOld - start + 1;
  };
  if (toolName === "write") {
    if (typeof value?.content === "string") {
      const lines = value.content.split("\n");
      if (lines.length && lines.at(-1) === "") lines.pop();
      added = lines.length;
    }
  } else if (Array.isArray(value?.edits)) {
    for (const edit of value.edits as { oldText?: unknown; newText?: unknown }[]) pair(edit?.oldText, edit?.newText);
  } else pair(value?.oldText, value?.newText);
  return added || removed ? { added, removed } : undefined;
}
export interface CallRecord extends Binding {
  callId: string;
  parentCallId: string;
  tool: string;
  units: 0 | 1;
  isError: boolean;
  durationMs: number;
  detail?: string;
  files?: string[];
  addedLines?: number;
  removedLines?: number;
}
interface RunningCall extends Binding {
  rootId: string;
  parentId: string;
  tool: string;
  ran: boolean;
  descendantRan: boolean;
  detail?: string;
  files?: string[];
  addedLines?: number;
  removedLines?: number;
}
interface RootCall extends Binding { records: CallRecord[]; notices: string[] }

/** Per-call ancestry provides isolation for concurrent gateways and nested tools. */
export class Attribution {
  private readonly roots = new Map<string, RootCall>();
  private readonly calls = new Map<string, RunningCall>();
  constructor(private readonly management: ReadonlySet<string>) {}

  begin(id: string, binding: Binding, state: State, now = Date.now()): void {
    validateTarget(state, binding.taskId, binding.checkpointId, now);
    if (this.roots.has(id)) throw new Error("Duplicate task_run call ID");
    this.roots.set(id, { ...binding, records: [], notices: [] });
  }
  activeTasks(): string[] { return [...this.roots.values()].map((root) => root.taskId); }
  gate(event: CallEvent, state: State): string | undefined {
    if (this.management.has(event.toolName) || event.toolName === "task_run") {
      if (event.parentToolCallId) return "Call task management tools and task_run directly; nested work tools may only execute attributed work";
      return;
    }
    const parentId = event.parentToolCallId;
    if (!parentId) return "Create a leaf task and checkpoint, then execute work through task_run({taskId, checkpointId, tool, args})";
    const parent = this.calls.get(parentId);
    const rootId = parent?.rootId ?? parentId;
    const root = this.roots.get(rootId);
    if (!root) return "This call has no valid task_run attribution";
    try { validateTarget(state, root.taskId, root.checkpointId); }
    catch (error) { return (error as Error).message; }
    const detail = summarizeInput(event.input);
    const files = extractFiles(event.toolName, event.input);
    const counts = lineCounts(event.toolName, event.input);
    this.calls.set(event.toolCallId, {
      taskId: root.taskId, checkpointId: root.checkpointId, rootId, parentId,
      tool: event.toolName, ran: false, descendantRan: false,
      ...(detail ? { detail } : {}),
      ...(files ? { files } : {}),
      ...(counts ? { addedLines: counts.added, removedLines: counts.removed } : {}),
    });
  }
  executed(callId: string): void {
    const call = this.calls.get(callId);
    if (!call) return;
    call.ran = true;
    let parentId = call.parentId;
    while (this.calls.has(parentId)) {
      const parent = this.calls.get(parentId)!;
      parent.descendantRan = true;
      parentId = parent.parentId;
    }
  }
  end(callId: string, isError: boolean, durationMs?: number): CallRecord | undefined {
    const call = this.calls.get(callId);
    if (!call) return;
    this.calls.delete(callId);
    // tool_result proves execution; durationMs also covers execution whose result hook failed.
    if (!call.ran && durationMs === undefined) return;
    this.executedAncestors(call.parentId);
    const record: CallRecord = {
      taskId: call.taskId, checkpointId: call.checkpointId, callId, parentCallId: call.parentId,
      tool: call.tool, units: call.descendantRan ? 0 : 1, isError, durationMs: durationMs ?? 0,
      ...(call.detail ? { detail: call.detail } : {}),
      ...(call.files ? { files: call.files } : {}),
      ...(call.addedLines !== undefined ? { addedLines: call.addedLines, removedLines: call.removedLines } : {}),
    };
    this.roots.get(call.rootId)?.records.push(record);
    return record;
  }
  private executedAncestors(parentId: string): void {
    while (this.calls.has(parentId)) {
      const parent = this.calls.get(parentId)!;
      parent.descendantRan = true;
      parentId = parent.parentId;
    }
  }
  notify(callId: string, notices: string[]): void {
    // end() has removed the call, so find its gateway by the retained audit record.
    for (const root of this.roots.values()) {
      if (root.records.some((record) => record.callId === callId)) {
        root.notices.push(...notices);
        break;
      }
    }
  }
  finish(id: string): { records: CallRecord[]; notices: string[] } {
    const root = this.roots.get(id);
    this.roots.delete(id);
    for (const [callId, call] of this.calls) if (call.rootId === id) this.calls.delete(callId);
    return { records: root?.records ?? [], notices: root?.notices ?? [] };
  }
  clear(): void { this.roots.clear(); this.calls.clear(); }
}
