## What you get

One BB plugin that watches subagents of both OMP (`acp-omp`) and OpenCode
(`acp-opencode`) threads. Each provider can be enabled or disabled in plugin
settings; both are enabled by default.

- **A roster panel.** The header chip `N subagents` opens every subagent of the
  thread as a tree with its status, agent type, model, tools, tokens, cost, and
  latest action, plus totals and a status filter. Open an agent to read its
  transcript or final output.
- **An OMP timeline strip** under each `task` row.
- **Messaging.** A box in the panel sends a message to the main session: it
  starts a turn when the thread is idle and steers it when it is running. While
  an agent runs, its own panel has a box that asks the main agent to forward
  the message to that subagent.
- **Status outside the thread.** The sidebar row shows running or failed
  subagents, and a toast reports an agent that fails.
- **Commands** in the command palette and the thread actions menu, and two
  navigation pages: **OMP sessions** and **OpenCode sessions**, each showing
  only its own provider's sessions.
- **A `bb subagents-watcher` command**, two skills, and four read-only agent
  tools (`omp_subagents_roster`, `omp_subagent_read`,
  `opencode_subagents_roster`, `opencode_subagent_read`).

## Settings

`ompEnabled` (default `true`), `opencodeEnabled` (default `true`), and
`maxAgentsPerThread` (default `200`). Change them in BB plugin settings or with
`bb plugin config subagents-watcher set <key> <value>`.

## How it works

The plugin reads and watches OMP's session files under `~/.omp/agent/sessions`
and OpenCode's SQLite database at `~/.local/share/opencode/opencode.db` on the
machine that runs the thread.

## Requirements

- BB 0.47 or newer.
- OMP threads on `acp-omp` with the `omp` CLI on the thread's machine.
- OpenCode threads on `acp-opencode` with OpenCode 2.x and its `opencode.db`
  on the thread's machine.

## Limits

- Messages go to the main agent, which forwards a message meant for one
  subagent. The plugin does not kill or revive agents.
- OpenCode reads only its v2 SQLite tables.
- The OMP timeline strip depends on BB's internal timeline code; the failure
  mode is a missing strip.
- Sidebar status and the row menu item show in BB's own thread list, not in
  thread list plugins that draw their own rows.
