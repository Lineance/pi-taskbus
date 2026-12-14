# Taskbus mechanisms

For shortcuts, configuration, and tool input examples, see the [usage reference](./usage.md).

## Work attribution and confidence

The agent supplies a leaf task ID and a pending checkpoint ID to `task_run`, together with the work tool and its original arguments. The gateway preserves tool validation, permission checks, streaming, and cancellation. Nested in-process tools, including registered MCP tools, inherit the binding. Independent subagents count at the delegation boundary, and model-only tools require a dedicated adapter. Manual shell commands and extensions operating directly through Node.js are outside the tool event chain.

Each executed leaf call counts as one effort unit, including calls that return errors. A tool call blocked by validation, permissions, or cancellation before execution counts zero. An orchestration call with executed children keeps an audit entry; its leaf calls supply the effort. Executed calls also retain an argument summary (JSON, capped at 200 characters) and, for mutating tools, the touched file path in the session journal; queries over that log never include blocked or pre-execution-aborted calls.

Checkpoint confidence is `decay ^ effort × 0.6 ^ (penaltySeconds / 900)`. A new checkpoint starts at 100% with zero effort and no extension penalty. Each agent-requested extension adds its full duration to `penaltySeconds`. The default decay is `0.95`. Task confidence is the effort-weighted mean of active descendant checkpoints, including completed ones, with weight `max(1, effort)`. The default reminders trigger below 60% and 30% after counted calls, with a five-unit repeat interval. A separate reminder suggests splitting tasks with more than eight checkpoints.

Completion records a result summary and freezes the confidence score. Reopening requires a reason and retains effort. A checkpoint split archives the original and distributes historical effort and extension penalty according to the split shares. A task split keeps the checkpoint IDs and assigns each active checkpoint to one child. Progress uses `(done + ignored) / total` for current checkpoints, so checkpoint splits can change the denominator.

## Durable state

Pages are virtual roots with globally unique P-/T-/CP- IDs. A default page receives historical top-level tasks without changing their IDs. The journal keeps its v1 envelope; historical events replay in compatibility mode, while newly emitted task creation requires an explicit pageId for top-level tasks. No delete, drop, cancel, or replacement action removes node history. Archived split checkpoints remain inspectable and cannot execute, satisfy prerequisites, or be new dependency targets.

Task state replays from the current Pi session branch; the envelope includes a semantic revision to preserve interpretation of older events. Work records go to a write-ahead recovery journal before session persistence, and a failed write pauses attribution until recovery. Pi’s session records hold the original tool arguments and results.

Each node stores its own ignore switch, prerequisite edges (strict/soft), and direct dirty reasons. Certainty, effective ignore, aggregate dirty, completion, and blockers are derived. An ignored ancestor masks descendants without overwriting their independent switches or original completion bits. Restoring ignore sets the restored subtree dirty and retains completion evidence until refresh explicitly keeps or reopens it.

## Derived states

Checkpoint certainty is certain or ignored, independently of pending/done/archived/timed out. A task is ignored when explicitly/inherited ignored or all nonempty children are ignored, certain when all children are certain, otherwise uncertain. Empty leaves remain certain and unplanned, never done; an unplanned descendant blocks ancestor completion. Nonignored tasks become done when every descendant checkpoint is done or ignored and no nonignored empty leaf remains. Progress counts done plus ignored, with separate counts; ignored nodes never satisfy done prerequisites.

## Dependencies and invalidation

Strict prerequisites must be certain when assigned and remain certain; soft prerequisites must remain nonignored. Ignore operations are simulated atomically and rejected if any retained prerequisite violates its certainty invariant. Execution checks checkpoint, owning task, and all ancestors: strict prerequisite clean+certainly done, soft prerequisite clean+done (certain or uncertain). Dirty prerequisites may be assigned but immediately dirty the dependent. Archived prerequisites retained after split block refresh until explicitly removed/replaced.

Cycle validation combines task-to-child completion edges and explicit dependency edges, including effective inherited prerequisite requirements, to reject containment-mediated deadlocks. Dependencies may cross pages.

Ignore/restore, split, reopen, dependency changes, and adding work invalidate prior dependents, including dependents of aggregate ancestors. Dirty propagation reaches a fixed point through explicit dependents, affected descendants, and ancestor aggregation. Direct task invalidation records dirty on its existing descendants as well, so reviewing the task never confirms their results in bulk. Ignored descendants retain their reasons but do not contribute aggregate dirty until restored. Only direct/ancestor-direct dirty blocks a healthy descendant's execution; aggregate-only dirty prevents using a task as a prerequisite but does not block healthy siblings. Running work reserves its task ancestry and prerequisite evidence; mutations that would affect an active target's validity/evidence are rejected before persistence.

## Deadlines and journal replay

A checkpoint’s initial budget is set on creation and capped at the session’s `maxBudgetSeconds` (default 300). The cap also applies to split parts, backfills, and each extension request. The first admitted gateway starts the initial countdown. A forced countdown takes precedence over the current budget deadline, even when prerequisites block the checkpoint; it leaves the recorded allocation unchanged. Cancelling it restores the budget deadline or returns a checkpoint revived from timeout to that status. Completion and archival remove timers from the scheduler. Reopening keeps the existing allocation and budget deadline, if one exists.

When the session config sets `budgetsEnabled: false`, checkpoint budgets become optional at creation, no countdowns or timeouts are scheduled, and work admission no longer requires a budget; a user-forced countdown remains available as an on-demand timebox.

The agent loop charges the active interval from `agent_start` through `agent_end`, including model requests and tools. Both ordinary and forced timers pause between runs. Resume shifts their deadlines and timing origins by the idle interval, which keeps remaining and elapsed time unchanged. Pause and resume events replay from the journal. After a crash or when opening an older session without a pause marker, Taskbus freezes the clock at the last recorded event before charging time in a new run.

After-call countdown summaries follow the session's `countdownReports` setting. The default `1` reports after every attributed call — the behavior sessions have always had. An array such as `[30, 10]` reports a checkpoint when its remaining share of the allocation crosses 30% or 10% since the last report, merging every level crossed in one call; forced countdowns use their forced duration as the share's denominator, and checkpoints without a known allocation only get the first-sight report. A plain number N reports every N attributed calls with running countdowns, and an empty array disables the summaries. Threshold and interval modes also report a first sight after budget or forced-countdown starts and after session restores, because the last reported share lives in memory. Timeout notices are independent of this setting.

A timeout blocks work and refresh. The agent can call `budget_extend` on a timed-out checkpoint with a budget, or the user can set a forced countdown. An extension increases the allocation and starts a fresh interval for the requested seconds; during an idle period it waits for the next agent run. Prerequisites still gate work. An already admitted tool can report its result after expiration. The agent receives timeout notices with the extension action and confidence cost, plus remaining-time snapshots after tool calls. Legacy checkpoints with a missing budget need a backfill before work can run.

Elapsed time accumulates while a checkpoint’s timer and the agent loop are both running. Completion and timeout freeze the value; a timeout counts up to the effective deadline. A later timer adds its active interval without counting the gap. A current checkpoint completed without starting a timer has zero recorded time. Older completions without timing evidence remain unknown.

A checkpoint row always shows `used / allocated`, with allocation equal to the initial budget plus all granted extensions. In Task and Page totals, unfinished checkpoints contribute `used / allocated` and completed checkpoints contribute `used / used`. For example, a checkpoint allocated 120s that completed in 45s shows `45.0s / 120.0s` on its own row and adds `45.0s / 45.0s` to its task and page. A timeout keeps both contributions, and user-forced timers can make elapsed time exceed the recorded allocation. Parallel checkpoints count separately. The views refresh every 100 ms during active countdowns and show tenths of a second.

## Requirements

Tasks and checkpoints store optional `verify` rule lists over the attributed call log. A rule matches a call when the tool name equals the rule's `tool`, the call's argument summary contains `contains` (when present), and the call succeeded (when `expectSuccess` is set); `minCalls` counts matching calls, defaulting to one. Blocked or pre-execution-aborted calls never appear in the log, so matching only sees real executions.

Gating happens inside the completion transition: the declaring checkpoint's own rules must be satisfied by calls attributed to that checkpoint, and when a completion would finish the nearest ancestor task that declares rules, those rules are checked against the calls attributed anywhere in that task's subtree. Unsatisfied rules reject the completion and name the missing evidence. Completing the last checkpoint of a chain without any rule emits a notice that the work finished without machine-checked evidence. `checkpoint_split` drops the source checkpoint's rules unless a part declares its own; `task_split` keeps the branch task's rules over the whole subtree. Rules guard against forgetting to run the declared work, not against fabricating matching calls; `expectSuccess` narrows this to successful runs.

## Refresh and queries

Refresh is atomic per node, requires a review summary, and can replace the complete prerequisite set. It rejects archived/ignored/dirty prerequisites, allows clean pending prerequisites, and requires a done checkpoint to explicitly choose keep or reopen. Task completion stays derived. A kept result with a clean pending prerequisite still cannot unblock downstream work: admission recursively checks the prerequisites of the evidence being consumed. Aggregate dirty cannot be cleared by refreshing the ancestor: its dirty descendants must be handled. A material dependency/result change invalidates successors; unchanged acknowledgment clears only direct dirty. Changing a task's prerequisites during refresh leaves descendants dirty for independent review. An available query returns globally referenceable leaf-task/checkpoint pairs, plus detailed blockers for waiting/ignored/dirty/done/archived/unplanned or running work when requested, with optional page/task filters. Archived checkpoints are historical and appear in `list.archived` and history rather than the active available-work pairs.

## Views

Browsing page is independent of execution and creation. New top-level tasks explicitly specify pageId; descendants inherit it. Old pages/nodes remain. Page switching wraps with Alt+Shift+h/l in the resident tree and Shift+h/l in the full tree, preserving selection, folding, and search for each page. The trees use English labels, symbols, and colors to distinguish status, focus, and confidence. User-authored task text retains its language. Built-in tool renderers retain their native previews, diffs, and streaming output; other extension tools use a collapsible text fallback.
