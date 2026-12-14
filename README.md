# pi-taskbus

pi-taskbus gives Pi a task tree tied to the agent’s tool calls. Plan work in checkpoints, see what the agent is doing, and put a time budget on each step.

![Taskbus panel showing tasks and checkpoints in Pi](https://raw.githubusercontent.com/Moonhalf383/pi-taskbus/main/assets/taskbus.png)

## Install and try it

Requires Node.js 22.19.0 or later; tested with Pi 1.5.2.

```sh
pi install npm:pi-taskbus
```

Restart Pi or run `/reload`. Ask the agent: “Plan this work in checkpoints, give each a time budget, and verify each step before marking it complete.” The agent manages the plan with `task_manage` and runs work through `task_run`.

## What to look for

- **Progress:** The tree above the editor shows tasks, checkpoints, and active work. Open `/taskbus` for the full tree, including blockers and completion summaries.
- **Time budgets:** Checkpoints, tasks, and pages show used and total time. Timers run while the agent thinks or calls tools and pause when it stops. The default allocation limit is 300 seconds. After a timeout, the agent can request more time at a confidence cost. Set `"budgetsEnabled": false` in the configuration to run without time pressure.
- **Switch it off:** `/taskbus off` releases the tools, hides the tree and freezes the timers; `/taskbus on` restores everything.
- **Hide the tree:** `/taskbus hide` clears the resident panel while Taskbus keeps tracking; `/taskbus show` brings it back.
- **Edit as text:** `/taskbus edit` opens the current page as editable text (IDs, statuses, budgets, summaries); submit and the agent reconciles the tree. `--file <path>` imports a plan from a file.
- **Prerequisites:** Tasks and checkpoints can wait for earlier work. If a prerequisite changes, affected work is marked for review.
- **Requirements:** Tasks and checkpoints can declare what the call log must show — reads of specific files, successful test runs, minimum call counts. The final completion of a gated task is rejected until the evidence exists.
- **Confidence:** A falling score is a signal to split a checkpoint into smaller steps. It measures how much work a checkpoint is covering; verification comes from the checkpoint’s result.

| Action | Full tree (`/taskbus`) | Pi main view |
| --- | --- | --- |
| Move selection | `j` / `k` | `Alt+j` / `Alt+k` |
| Fold or unfold | `h` / `l` | `Alt+h` / `Alt+l` |
| Switch pages | `Shift+h` / `Shift+l` | `Alt+Shift+h` / `Alt+Shift+l` |
| Set a missing budget or toggle a forced countdown | `t` | `Alt+t` |

In the full tree, `Enter` opens details, `/` searches, and `Esc` closes the tree.

## Further reading

- [Usage reference](https://github.com/Moonhalf383/pi-taskbus/blob/main/docs/usage.md): shortcuts, tool examples, configuration, and recovery.
- [Mechanisms](https://github.com/Moonhalf383/pi-taskbus/blob/main/docs/mechanisms.md): counting rules, dependency semantics, timers, and session replay.
- [Example configuration](./taskbus.example.json) · [Changelog](./CHANGELOG.md) · [Verification](https://github.com/Moonhalf383/pi-taskbus/blob/main/docs/verification.md) · [Release procedure](https://github.com/Moonhalf383/pi-taskbus/blob/main/RELEASING.md)

Licensed under [MIT](./LICENSE).
