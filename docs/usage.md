# Taskbus usage reference

For installation and a quick start, see the [README](../README.md). For detailed behavior, see [Mechanisms](./mechanisms.md).

## Views and shortcuts

The resident tree above the editor shows work in progress without taking over the editor. Use `/taskbus` to open the full tree.

| Action | Full tree | Resident tree |
| --- | --- | --- |
| Move selection | `j` / `k` or arrow keys | `Alt+j` / `Alt+k` |
| Fold or unfold | `h` / `l` or left/right arrows | `Alt+h` / `Alt+l` |
| Switch pages | `Shift+h` / `Shift+l` | `Alt+Shift+h` / `Alt+Shift+l` |
| Toggle a forced countdown or set a missing budget | `t` | `Alt+t` |

In the full tree, use `/` to search and `c` to clear the search, `Enter` to toggle details, and `PgUp` / `PgDn` to scroll them. `o` expands all nodes, `z` folds them all, and `g` / `G` selects the first or last visible row. `Esc` closes the tree. Page navigation preserves each page’s selection, folds, and search.

Both views use `←S:CP-1` for strict prerequisites and `←s:T-1` for soft prerequisites. A `^` indicates an inherited prerequisite. Narrow rows can show a count instead. Details list the relevant page, state, and blocker reasons.

The shortcut rows above also apply while Taskbus is enabled; `/taskbus off` removes the resident tree and ignores the shortcuts until `/taskbus on`.

Run `/taskbus json` to inspect state, `/taskbus history` to inspect recent events, and `/taskbus recover` to retry pending accounting after resolving a persistence error.

## Enabling and disabling

`/taskbus off` fully disables Taskbus for the current session branch: work tools are released from the `task_run` gateway, `task_manage` and `task_run` are no longer declared to the model, the resident tree and shortcuts disappear, and countdowns freeze. `/taskbus on` restores all of it. The toggle is recorded as a session event, so it survives branch switches and replays. Disabling is rejected while a `task_run` call is still active. Disabling on one branch does not affect siblings.

## Editing the plan as text

`/taskbus edit` opens a multi-line editor pre-filled with the current page's tree as readable text — IDs, statuses, budgets, summaries and dependency hints on every line. Edit freely: retitle lines, remove them, or write new ones, then submit to send the plan to the agent, which reconciles the tree with `task_manage` (rename changed IDs, ignore removed lines, create unknown ones, map `deps:` hints to dependencies) and replies with a summary of applied actions. `Esc` cancels; submitting unchanged text sends nothing.

`/taskbus edit --file <path>` pre-fills the editor from a file instead (relative paths resolve against the session's working directory), so a plan written anywhere can be imported and adjusted before submission. Editing requires Taskbus to be enabled; a session with `budgetsEnabled: false` tells the agent to create checkpoints without budgets.

## Countdown controls

Each checkpoint row shows `used / allocated`, including any extensions in the allocation. Running rows are blue, unstarted or paused timers are gray, and timeouts are purple. `F:` marks a user-forced timer. Completed rows use the checkpoint’s confidence color. In task and page totals, completed checkpoints contribute actual elapsed time to both sides. Select a row and open its details to see the remaining countdown or the pause state.

- **Missing budget (`—s`):** Select the checkpoint, press the timer shortcut, and enter a duration in seconds. The agent can also use `budget_set`. A backfilled budget starts on the first admitted work call. Model requests and tools count toward elapsed time; waiting between agent runs does not.
- **Forced countdown:** Select an unfinished or timed-out checkpoint with a budget. Press the timer shortcut and enter a duration. Press it again to cancel. Cancelling restores the ordinary deadline: if that deadline has passed or the checkpoint was revived from timeout, it returns to the timed-out state. Prerequisites still determine whether work can run.

## Agent tools

`task_manage` plans and updates work. A top-level task requires `pageId`; child tasks inherit their parent’s page. The agent can inspect the tools and their schemas with `task_manage`’s `tools` action.

Every executed work call is recorded in the session journal with a short argument summary and, for mutating tools, the touched file paths. Completing a checkpoint reports its change set alongside the result; the full tree's details view lists each node's changed files and line counts under `Changes:`, and tree rows show a proportional `+++---` bar for checkpoints with recorded changes.

Example `task_manage` call:

```json
{
  "action": "task_create",
  "pageId": "P-1",
  "title": "Update request handling",
  "checkpoints": [
    { "title": "Inspect existing behavior", "budgetSeconds": 120 },
    { "title": "Implement and verify the change", "budgetSeconds": 280 }
  ]
}
```

Use the returned IDs in a separate `task_run` call. The `args` object is the original tool’s input:

```json
{
  "taskId": "T-1",
  "checkpointId": "CP-1",
  "tool": "read",
  "args": { "path": "src/index.ts" }
}
```

### Requirements and verification

Tasks and checkpoints accept an optional `requirements` rule list describing what the attributed call log must contain before the work counts as done:

```json
{
  "requirements": [
    { "tool": "read", "contains": "docs/spec.md" },
    { "tool": "bash", "contains": "npm test", "expectSuccess": true },
    { "tool": "grep", "minCalls": 3 }
  ]
}
```

A call satisfies a rule when the tool matches, the call's argument summary contains `contains` (when given), and the call did not return an error (when `expectSuccess` is set); `minCalls` (default 1) counts matching calls. The rules gate the checkpoint that declares them, and the nearest ancestor task that declares them gates its whole subtree: completing the final checkpoint of a gated task is rejected while any rule is unmet, with the missing evidence listed. Rules are set at creation or with the `requirements` action (an empty list clears them); completing work without any requirements anywhere in the chain emits a one-time notice instead. Declare rules when an objective acceptance command or required reading exists; omit them rather than inventing token rules. Rules guard against forgetting, not deception — and `expectSuccess` additionally rejects runs that failed.

### Management actions

| Purpose | `task_manage` actions |
| --- | --- |
| Inspect | `pages`, `available(pageId?, taskId?, includeBlocked?)`, `list(taskId?, pageId?)`, `history(id?, limit?)`, `tools(query?)` |
| Plan | `page_create(title)`, `task_create(title, checkpoints, pageId?, parentId?, dependencies?)`, `checkpoint_add(taskId, title, budgetSeconds, dependencies?)`, `rename(id, title)` |
| Backfill a budget | `budget_set(checkpointId, budgetSeconds)` |
| Request time after a timeout | `budget_extend(checkpointId, budgetSeconds)` |
| Review | `ignore(id, ignored, reason)`, `dependencies(id, dependencies, reason)`, `refresh(id, summary, dependencies?, outcome?)` |
| Record outcomes | `complete(checkpointId, summary)`, `reopen(checkpointId, reason)` |
| Refine | `checkpoint_split(checkpointId, parts)`, `task_split(taskId, groups)` |

`budget_extend` adds `budgetSeconds` to a timed-out checkpoint's allocation and starts a new countdown during the agent run. Each request must be within `maxBudgetSeconds` (300 by default). Adding `t` seconds multiplies the current confidence by `0.6^(t/900)`. For example, `{ "action": "budget_extend", "checkpointId": "CP-1", "budgetSeconds": 60 }` adds one minute and retains about 96.7% of the previous confidence. Initial allocations and user-forced countdowns carry no extension penalty.

A prerequisite is an object such as `{ "id": "T-1", "kind": "strict" }`; `kind` is `strict` or `soft`. Ask for `available` with `includeBlocked: true` to see why work is blocked. Refreshing a completed checkpoint requires `outcome: "keep"` or `outcome: "reopen"`.

Checkpoint splits use at least two parts, each with `title` and `budgetSeconds`. Supply `share` for every part to distribute historical effort proportionally, or omit every share for an even split. Parts inherit the original prerequisites unless `dependencies` is provided. A task split uses at least two groups with `title`, `checkpointIds`, and optional `dependencies`.

## Countdown report frequency

`countdownReports` controls the after-call countdown summaries injected for the agent. The default `1` reports after every attributed call — the original behavior. Set an array such as `[30, 10]` to report only when a running checkpoint's remaining share of its allocation crosses 30% or 10% (several thresholds crossed in one call are merged into one message), a number such as `5` to summarize every 5th attributed call, or `[]` to disable the summaries. Threshold and interval modes also report a first sight after each budget start, budget extension, forced countdown start, or session restore. Threshold shares need a known allocation: checkpoints without a stored budget only get the first-sight report. Timeout notices are unaffected.

## Configuration

Taskbus merges defaults, `<Pi agent dir>/taskbus.json` (usually `~/.pi/agent/taskbus.json`), and a trusted project’s `.pi/taskbus.json`, in that order. Scalar settings merge individually; `thresholds` replaces the entire array. Each session saves its effective configuration. For example, set this before starting a new session to allow longer checkpoint budgets:

```json
{ "maxBudgetSeconds": 600 }
```

`"defaultEnabled": false` starts new sessions with Taskbus disabled: tools run unrestricted, the tree is hidden, and the agent receives a one-line notice (`Taskbus is off: work tools run unrestricted; /taskbus on re-enables planning and attribution.`) so it knows the state. `/taskbus on` enables it for the session. `/taskbus hide` and `/taskbus show` toggle the resident tree without touching anything else: Taskbus keeps tracking, gating and timing while the tree is hidden.  and  toggle the resident tree without touching anything else: Taskbus keeps tracking, gating and timing while the tree is hidden. Set `"budgetsEnabled": false` to run a session without time pressure: checkpoint budgets become optional, no countdowns or timeouts are scheduled, and work admission no longer requires a budget. User-forced countdowns still work as an on-demand timebox.

See [`taskbus.example.json`](../taskbus.example.json) for all settings and reminder templates.

## Recovery and local development

After fixing a persistence error, run `/taskbus recover` on the original session branch. Work accounting uses a recovery journal under `<Pi agent dir>/taskbus-recovery/`. If Pi exits during a tool call, inspect external changes before deciding whether to retry.

From a source checkout:

```sh
npm ci
npm run validate
npm run test:package
pi -ne -e ./src/index.ts --no-session
```

`npm run validate` checks TypeScript and runs the tests; `npm run test:package` installs a generated tarball in a temporary project and loads it through Pi. For an interactive check, `-ne` skips discovery of installed extensions so the explicit `-e` loads this checkout’s Taskbus. `--no-session` starts an ephemeral session. See [Verification](./verification.md) and the [release procedure](../RELEASING.md).
