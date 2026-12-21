# Subagents Watcher for BB

Watch the subagents of both [OMP](https://github.com/can1357/omp) (`acp-omp`)
and [OpenCode](https://opencode.ai) (`acp-opencode`) threads inside
[BB](https://getbb.app). One plugin, with each provider enabled or disabled
independently in plugin settings (both enabled by default).

## What you get

- **A roster panel.** The header chip `N subagents` (with a live count) opens a
  side panel with every subagent of the thread as a tree: status, agent type,
  model, tools, tokens, cost, and its latest action. The header sums tokens and
  cost and filters by status. Open an agent to read its transcript or final
  output; a failed agent shows its error. OMP patch artifacts are shown too.
- **A timeline strip (OMP).** Below each OMP `task` row in the dialog, one line
  per agent: status glyph, name, and what it is doing now.
- **Status outside the thread.** The sidebar row of a supported thread shows
  how many subagents are running or failed in the latest batch, and a toast
  reports an agent that fails, with a button that opens it.
- **Commands.** `Open subagents` and `Open next running subagent` in the command
  palette, and `Open subagents` in the thread actions menu.
- **Separate sessions pages** in the navigation rail: **OMP sessions** and
  **OpenCode sessions**, each listing only its own provider's sessions with
  subagent counts (a disabled provider shows a settings note).
- **Messaging.** A box at the bottom of the panel sends a message to the main
  session through BB: it starts a turn when the thread is idle and steers it
  when it is running. While an agent runs, its own panel has a box that asks
  the main agent to forward the message to that subagent.
- **A CLI**, `bb subagents-watcher`, with skills for agents, and four read-only
  agent tools: `omp_subagents_roster`, `omp_subagent_read`,
  `opencode_subagents_roster`, `opencode_subagent_read`.

## Settings

Both providers are on by default. Toggle them from BB plugin settings or CLI:

```sh
bb plugin config subagents-watcher set ompEnabled false
bb plugin config subagents-watcher set ompEnabled true
bb plugin config subagents-watcher set opencodeEnabled false
bb plugin config subagents-watcher set opencodeEnabled true
bb plugin config subagents-watcher set maxAgentsPerThread 200
bb plugin config subagents-watcher
```

When a provider is off, its threads show no chip/roster, its CLI/tool routes
return a disabled error, and its sessions page shows a disabled note instead
of sessions.

## Requirements

- BB 0.47 or newer.
- OMP: threads on the `acp-omp` provider, with the `omp` CLI on the thread's
  machine; reads `~/.omp/agent/sessions`.
- OpenCode: threads on the `acp-opencode` provider, OpenCode 2.x on the
  thread's machine, database at `~/.local/share/opencode/opencode.db`
  (override with `XDG_DATA_HOME` or `OPENCODE_DB`).
- Node's built-in `node:sqlite` (Node 22.5+) in the host daemon for OpenCode.

## Install

```sh
bb plugin build
bb plugin install . --yes
```

## CLI

```
bb subagents-watcher list [--json] [--provider omp|opencode]
bb subagents-watcher agents <thread-id> [--json]
bb subagents-watcher transcript <thread-id> <agent> [--json]
bb subagents-watcher output <thread-id> <agent> [--json]
bb subagents-watcher inject [--json] [--agent <id>] <thread-id> <message>
```

The provider is detected from the thread. For `inject`, everything after
`<thread-id>` is the message, verbatim.

## How it works

- `src/host.ts` runs in the BB host daemon on the machine that owns the data.
  It reads OMP session directories (confined to the OMP sessions root) and
  opens `opencode.db` read-only, following `session_v2.parent_id` recursively.
  It watches both the OMP artifacts dirs and the OpenCode database directory,
  emitting change signals so live rosters update without polling loops.
- `server.ts` maps a BB thread to its OMP session UUID or OpenCode session id
  through `thread/identity`, caches the binding, checks `ompEnabled` /
  `opencodeEnabled`, and relays host signals over BB realtime.
- `src/omp.ts` and `src/opencode.ts` hold the pure parsing/status logic.
- `src/roster-store.ts` is one roster per thread, shared by the chip, the
  panel, the timeline strip and the sidebar row status.

## Limits

- Messages go to the main agent. OMP and OpenCode have no external channel for
  steering one subagent: a message to an agent is a request that the main
  agent forwards (OMP via `write agent://<id>`, OpenCode via the `subagent`
  tool's `sessionID` parameter). This plugin does not kill or revive agents.
- Updates come from file/database watching; the fallback poll is 10 s while an
  agent runs and 30 s after. A thread that is no longer on screen is polled
  only until its running agents settle.
- Only the newest 500 transcript entries are shown for a long agent.
- OpenCode reads only its v2 SQLite tables (`session_v2` / `session_message`).
- The OMP timeline strip reads BB's internal timeline code, which is not a
  public API; the failure mode is a missing strip.
- The agent tools reach a session when it starts; a session already running
  sees them after a restart.
- The sidebar row status and thread action show in BB's own thread list, not in
  thread list plugins that draw their own rows.

## Development

```sh
npm install
npm run typecheck
npm test
bb plugin build
bb plugin install . --yes
```

## License

MIT
