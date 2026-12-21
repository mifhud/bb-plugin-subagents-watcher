---
name: opencode-subagents
description: "Inspect and steer the subagents of an OpenCode (acp-opencode) thread: list the roster, read a subagent's transcript or final output, and message the OpenCode session from BB."
---

# OpenCode subagents

OpenCode subagents are not BB threads. OpenCode stores every child session in
the same `opencode.db` SQLite database as its parent (`session_v2.parent_id`).
This plugin reads that database through its host entry and exposes the roster
in BB, including when OpenCode's ACP layer hides the `subagent` tool calls.

OpenCode support can be turned off in the plugin settings:
`bb plugin config subagents-watcher set opencodeEnabled false` (default `true`).

```
bb subagents-watcher list [--json] [--provider opencode]   sessions on every machine, with subagent counts
bb subagents-watcher agents <thread-id> [--json]           roster: status, tools, tokens, cost, task
bb subagents-watcher transcript <thread-id> <agent> [--json]
bb subagents-watcher output <thread-id> <agent> [--json]   final assistant text
bb subagents-watcher inject [--json] [--agent <id>] <thread-id> <message>
                                                           start a turn when idle, steer when running
```

- `<thread-id>` must be a BB thread whose provider is `acp-opencode`.
- `<agent>` is an OpenCode child session id (`ses_...`) from the roster.
- Statuses: `running` (busy and written in the last 90 s), `finished`,
  `failed` (idle outcome failed), `interrupted` (cancelled/interrupted), and
  `partial` (busy but silent for 90 s: an orphaned subagent).
- `--json` is a flag only before the positional arguments (or on its own for
  `list`/`agents`/`transcript`/`output`). For `inject`, everything after
  `<thread-id>` is the message, verbatim: a literal `--json` in it stays.
- `inject` talks to the OpenCode main agent. With `--agent <id>` it still goes
  to the main agent, but as an instruction to continue that live subagent with
  the `subagent` tool's `sessionID` parameter instead of acting on it. Use the
  id from the roster, and only for an agent that is `running`.
- `list` covers every connected machine plus each machine that has an OpenCode
  thread, newest session first; a machine that cannot be reached is named on
  stderr and skipped. `--provider opencode` limits the list to OpenCode sessions.

## Agent tools

Inside a thread the same read paths are available as native tools, bounded to
20 000 characters (a cut says so, naming how much was shown):

- `opencode_subagents_roster` `{ threadId? }` — the roster, like `agents`.
- `opencode_subagent_read` `{ agentId, part?: "output" | "transcript", threadId? }` —
  one subagent's final output (default) or the newest part of its transcript.

`threadId` defaults to the current thread. There is no tool to inject; use the
CLI for that.
