# Changelog

## [Unreleased]

`/taskbus hide` and `/taskbus show` toggle the resident tree without affecting tracking, gating or timing. The choice is a session event and replays with the branch.

Replay hardening: the management-tool requirements tolerance now covers creation and split events (`task_created`, `checkpoint_added`, `checkpoint_split` parts, `task_split` groups) as well as requirements changes, so journals written before the rejection existed restore with those rules sanitized out instead of failing to load. Pre-rename journals replay `verify` rules as `requirements`, keeping restored gates binding.

Budget extensions clear the countdown-report share memory (`countdownReports` threshold mode): the extended allocation reports on first sight and threshold crossings fire again instead of staying silent until the next restore.

`task_run` repair also parses a stringified inner `args` inside double-nested inputs; `write` line counts ignore a trailing newline; panel change bars scan the journal once per render; re-enabling Taskbus no longer duplicates restored tool names in the active set. The `requirements` action and creation-time rules now accept an empty list — the documented clear behavior — instead of rejecting it.

Journal semantics bumped to 8: requirements naming management tools (`task_manage`/`task_run`) are rejected at creation and when set, because such rules could never be satisfied; journals written before the rule existed replay with those rules sanitized out.

Argument repair before schema validation: `task_manage` coerces numeric strings for `budgetSeconds` (top level, checkpoints, split parts), and `task_run` parses a stringified JSON `args` object and unwraps an input that landed entirely under `args`. Anything ambiguous passes through untouched so validation keeps reporting it.

New `defaultEnabled` configuration option (default `true`). Setting it to `false` starts new sessions with Taskbus disabled — tools released, tree hidden, countdowns frozen — and gives the agent a one-line notice that Taskbus is off and `/taskbus on` re-enables it. Journals written before the option existed replay as enabled.

New `countdownReports` setting keeps per-call countdown summaries as the default (`1`) and adds opt-in throttling: an array such as `[30, 10]` fires only when a running checkpoint's remaining share crosses a configured threshold (merged when several fall in one call), a number summarizes every N attributed calls instead, and an empty array disables them. Threshold and interval modes add a first-sight report after budget or forced-countdown starts and after session restores. Timeout notices are unaffected.

Tasks and checkpoints accept optional `requirements` rules over the attributed call log — `{tool, contains?, minCalls?, expectSuccess?}` — set at creation or with the new `requirements` action (an empty list clears them). Completing a gated checkpoint, or the final checkpoint of a task whose rules are unsatisfied, is rejected with the missing evidence listed; completions without any rule emit a one-time unverified notice. Splits drop checkpoint rules unless a part declares its own, and branch tasks keep their rules over the whole subtree after task_split.

Attributed work calls now retain an argument summary and, for mutating tools, the touched file path in the session journal. Changed files surface where users read them: the full tree's details view lists per-node file counts, added/removed line counts (derived from the recorded edits), and the touched paths, tree rows show a proportional +++/--- change bar, and completing a checkpoint reports its change set alongside the result. The details history renders human-readable one-line event summaries instead of raw JSON. Unverified-completion notices, requirement rules and gating arrive in the next change. The taskbus system-prompt section describes time budgets only when `budgetsEnabled` is on, and otherwise explains the optional-budget behavior.

`/taskbus edit [--file <path>]` opens the current page's task tree as editable text in a multi-line editor. Submitting sends the current tree and the edited text to the agent, which reconciles the tree with task_manage — renaming changed IDs, ignoring removed lines (nodes are never deleted), creating new ones, and mapping deps: hints to dependencies — and replies with a summary. Unchanged submissions send nothing; `--file` pre-fills the editor from a file.

`/taskbus on|off` fully enables or disables Taskbus for the current session branch. Disabling releases work tools from the `task_run` gateway, stops declaring `task_manage` and `task_run` to the model, hides the resident tree and shortcuts, and freezes countdowns; enabling restores everything. The state is recorded as a session event, replays with the branch, and toggling is rejected while work calls are active.

New `budgetsEnabled` configuration option (default `true`). Setting it to `false` runs the session without time pressure: checkpoint budgets become optional, no countdowns or timeouts are scheduled, and work admission no longer requires a budget. User-forced countdowns still work as an on-demand timebox.

## [0.1.4]

Checkpoint rows show used time against the full allocation. Task and page totals use actual elapsed time for completed checkpoints. Timers pause whenever the agent loop stops. The agent can request more time after a timeout using `budget_extend`; adding `t` seconds multiplies the checkpoint’s confidence by `0.6^(t/900)`.

## [0.1.3]

Checkpoint countdowns in both task trees now refresh every 100 ms and show tenths of a second. Timed-out checkpoint details show elapsed time, which remains included in task and page totals.

## [0.1.2]

New checkpoints and split parts require `budgetSeconds`. The first admitted `task_run` starts the budget countdown. `maxBudgetSeconds` sets the allocation cap and defaults to 300 seconds. Confidence starts at 100% and decays with counted work. Timed-out checkpoints appear in purple and require a user-started forced countdown to resume. Use `t` in `/taskbus` or `Alt+t` in Pi to start or cancel a forced countdown. The agent receives timeout notices and remaining-time updates after tool calls. Legacy checkpoints need a one-time budget backfill before work can run. Tree rows show gray budgets, blue countdowns, and purple expired timers, with a fixed-width, left-aligned confidence column. Completed checkpoints show actual elapsed time in their confidence color; tasks and pages show elapsed time against the sum of unfinished budgets and completed durations.

## [0.1.1]

Release packaging update with a version bump to 0.1.1; no runtime changes.

## [0.1.0]

Both trees expose strict/soft and inherited prerequisite markers plus blocked status. Dependency details show cross-page targets and blocker reasons on wrapped, scrollable lines.

Initial release includes a paged task forest with cross-page strict/soft prerequisites, reversible ignore, derived certainty/completion, transitive dirty tracking, explicit refresh, and available-work queries with blockers. Legacy session trees migrate into the default page with IDs preserved.

Initial release of pi-taskbus, tested with Pi 1.5.2 and requiring Node.js 22.19.0 or later.

Task trees organize work into leaf tasks and binary checkpoints, with count-based progress, effort-based granularity confidence, configurable reminders, and checkpoint or task splitting that preserves historical effort. Work tools run through task_run with explicit attribution, including nested in-process calls, concurrent task isolation, and execution auditing.

The terminal interface provides a bounded resident tree above the editor and a searchable full tree with keyboard navigation, node details, and shared folding state. Semantic colors separate status, focus, confidence, and informational text across dark and light appearances. Built-in tools retain native diff, source-preview, and streaming renderers, while task_manage presents compact summaries with expandable details.

Session events preserve branch-local task state and configuration, and a recovery journal supports replaying interrupted accounting writes through /taskbus recover. Built-in interface text and default reminders are English, and user-authored content retains its original language.

Compatibility covers host-process tools that support nested execution. Model-only tools require dedicated adapters, independent subagents count the delegation call, and custom extension renderers currently use a collapsible text fallback.
