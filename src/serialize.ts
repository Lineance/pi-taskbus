import { type Checkpoint, type Envelope, type State, checkpointTimes, getTask, metrics, nodeState, subtree, unmetRequirements } from "./model.ts";

function statusLabel(completion: string): string {
  return completion === "certainly done" || completion === "uncertainly done" ? "done" : completion;
}

function dependencyHint(node: { dependencies?: { id: string; kind: string }[] }): string {
  return node.dependencies?.length ? ` deps: ${node.dependencies.map((edge) => `${edge.kind} ${edge.id}`).join(", ")}` : "";
}

function checkpointLine(state: State, checkpoint: Checkpoint, now: number, history: readonly Envelope[], depth: number): string {
  const status = nodeState(state, checkpoint.id);
  const times = checkpointTimes(checkpoint, now);
  const parts = [`- [${checkpoint.id}] ${checkpoint.title} [${statusLabel(status.completion)}${status.dirty ? ", dirty" : ""}]`];
  if (checkpoint.budgetSeconds !== undefined) parts.push(`${checkpoint.budgetSeconds + (checkpoint.extraBudgetSeconds ?? 0)}s`);
  if (checkpoint.status === "done" || (times.usedMs ?? 0) > 0) parts.push(`used ${((times.usedMs ?? 0) / 1000).toFixed(1)}s`);
  if (checkpoint.summary) parts.push(`— ${checkpoint.summary}`);
  const note = checkpoint.reason ?? checkpoint.review;
  if (note) parts.push(`(${note})`);
  if (checkpoint.requirements?.length) {
    const met = checkpoint.requirements.length - unmetRequirements(state, history, checkpoint.requirements, { checkpointId: checkpoint.id }).length;
    parts.push(`(requirements ${met}/${checkpoint.requirements.length})`);
  }
  return "  ".repeat(depth) + parts.join(" ") + dependencyHint(checkpoint);
}

/**
 * A readable, editable text form of one page's task forest. IDs stay on every
 * line so an agent can map user edits back to task_manage actions.
 */
export function serializePageTree(state: State, pageId: string, now = Date.now(), history: readonly Envelope[] = []): string {
  const page = state.pages.find((entry) => entry.id === pageId);
  if (!page) throw new Error(`Page ${pageId} was not found`);
  const rootIds = state.roots.filter((id) => state.pageByTask[id] === pageId);
  const summary = metrics({ ...state, roots: rootIds }, undefined, now);
  const lines = [`# Taskbus — ${page.id} "${page.title}" [${summary.completed + summary.ignored}/${summary.total} done]`];
  if (!rootIds.length) lines.push("(empty page — write your tasks below)");
  const walk = (taskId: string, depth: number): void => {
    const task = getTask(state, taskId);
    const status = nodeState(state, taskId);
    const counts = metrics(state, taskId, now);
    const label = statusLabel(status.completion);
    const parts = [`[${task.id}] ${task.title} [${label} ${counts.completed + counts.ignored}/${counts.total}${status.dirty ? ", dirty" : ""}]`];
    lines.push("  ".repeat(depth) + "- " + parts.join(" ") + dependencyHint(task));
    for (const checkpointId of task.kind === "leaf" ? task.checkpointIds : []) lines.push(checkpointLine(state, state.checkpoints[checkpointId], now, history, depth + 1));
    if (task.kind === "branch") for (const childId of task.childIds) walk(childId, depth + 1);
  };
  for (const rootId of rootIds) walk(rootId, 0);
  const archivedCount = Object.values(state.checkpoints).filter((checkpoint) => checkpoint.status === "archived" && state.pageByTask[checkpoint.taskId] === pageId).length;
  if (archivedCount) lines.push(`(${archivedCount} archived checkpoint${archivedCount === 1 ? "" : "s"} hidden)`);
  // Task-level verify status rides on the task's own line.
  const withRequirements = rootIds.flatMap((rootId) => subtree(state, rootId)).filter((taskId) => state.tasks[taskId]?.requirements?.length);
  for (const taskId of withRequirements) {
    const task = getTask(state, taskId);
    const met = task.requirements!.length - unmetRequirements(state, history, task.requirements!, { taskId }).length;
    const rendered = lines.findIndex((line) => line.includes(`[${task.id}]`));
    if (rendered !== -1) lines[rendered] = `${lines[rendered]} (requirements ${met}/${task.requirements!.length})`;
  }
  return lines.join("\n");
}
