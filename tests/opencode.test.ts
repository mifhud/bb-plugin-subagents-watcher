// Pure-logic tests for OpenCode row/message parsing and roster derivations.
// Run: npm test  (node:test + type stripping)
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { AgentSummary } from "../src/contract.ts";
import {
  clipOutput,
  deriveStatus,
  finalOutput,
  intentOf,
  latestBatchChildren,
  parseModel,
  parseTranscript,
  summarizeAgent,
  type MessageRow,
  type SessionRow,
} from "../src/opencode.ts";
import { buildAgentTree, flattenAgentTree } from "../src/roster-derive.ts";

const session = (extra: Partial<SessionRow> = {}): SessionRow => ({
  id: "ses_child",
  parent_id: "ses_root",
  title: "Say current time",
  directory: "/work",
  agent: "general",
  model: JSON.stringify({ providerID: "opencode", id: "deepseek-v4.1-flash-free" }),
  cost: 0,
  tokens_input: 100,
  tokens_output: 20,
  tokens_reasoning: 5,
  tokens_cache_read: 50,
  tokens_cache_write: 0,
  time_created: 1_000,
  time_updated: 2_000,
  time_busy: 1_100,
  time_idle: null,
  idle_outcome: null,
  ...extra,
});

const msg = (seq: number, type: string, data: unknown, time = 1_000 + seq): MessageRow => ({
  id: `msg_${seq}`,
  seq,
  type,
  data: JSON.stringify(data),
  time_created: time,
});

const assistant = (seq: number, content: unknown[], extra: Record<string, unknown> = {}) =>
  msg(seq, "assistant", {
    time: { created: 1_000 + seq * 100 },
    agent: "general",
    model: { providerID: "opencode", id: "deepseek-v4.1-flash-free" },
    content,
    ...extra,
  });

describe("parsing", () => {
  it("parses the model label and tool intent", () => {
    assert.deepEqual(parseModel(JSON.stringify({ providerID: "opencode", id: "x" })), {
      label: "opencode/x",
    });
    assert.equal(intentOf("shell", { command: "date" }), "date");
    assert.equal(intentOf("subagent", { agent: "general", description: "Say current time" }), "general: Say current time");
    assert.equal(intentOf("read", { filePath: "/a/b.ts" }), "/a/b.ts");
  });

  it("derives running, finished, failed, interrupted and orphaned statuses", () => {
    const now = 200_000;
    assert.equal(deriveStatus(session({ time_updated: 199_900 }), [], now), "running");
    assert.equal(deriveStatus(session({ time_updated: 1_000 }), [], now), "partial");
    assert.equal(
      deriveStatus(session({ time_idle: 2_500, idle_outcome: "succeeded" }), [], now),
      "finished",
    );
    assert.equal(
      deriveStatus(session({ time_idle: 2_500, idle_outcome: "failed" }), [], now),
      "failed",
    );
    assert.equal(
      deriveStatus(session({ time_idle: 2_500, idle_outcome: "interrupted" }), [], now),
      "interrupted",
    );
    assert.equal(
      deriveStatus(session(), [msg(1, "idle", { time: { created: 2_000 }, outcome: "failed" })], now),
      "failed",
    );
  });

  it("summarizes a running agent with its open tool, tokens and nested children", () => {
    const messages = [
      msg(1, "user", { time: { created: 1_000 }, text: "You are a subagent spawned by another session.\nDo the task" }),
      assistant(2, [
        { type: "text", text: "Working on it" },
        {
          type: "tool",
          id: "call-1",
          name: "shell",
          state: { status: "running", input: { command: "sleep 5" } },
          time: { created: 1_300 },
        },
      ], { tokens: { input: 10, output: 2, reasoning: 1, cache: { read: 40, write: 0 } } }),
    ];
    const summary = summarizeAgent(session({ time_updated: 9_500 }), messages, 10_000, {
      spawnedInLatestBatch: true,
      nested: ["ses_grand"],
    });
    assert.equal(summary.status, "running");
    assert.equal(summary.currentTool, "shell");
    assert.equal(summary.currentToolIntent, "sleep 5");
    assert.equal(summary.toolCount, 1);
    assert.equal(summary.requestCount, 1);
    assert.equal(summary.tokensIn, 150);
    assert.equal(summary.tokensOut, 25);
    assert.equal(summary.contextTokens, 50);
    assert.equal(summary.task, "Say current time");
    assert.equal(summary.hasMd, true);
    assert.equal(summary.spawnedInLatestBatch, true);
    assert.deepEqual(summary.nested, ["ses_grand"]);
  });

  it("collects subagent ids from the newest spawn batch", () => {
    const messages = [
      assistant(1, [
        {
          type: "tool",
          name: "subagent",
          state: { status: "completed", input: {}, metadata: { sessionID: "ses_old" }, content: [] },
        },
      ]),
      assistant(2, [
        {
          type: "tool",
          name: "subagent",
          state: {
            status: "completed",
            input: {},
            metadata: { sessionID: "ses_a" },
            content: [{ type: "text", text: "working (sessionID: ses_b)" }],
          },
        },
      ]),
    ];
    assert.deepEqual([...latestBatchChildren(messages)].sort(), ["ses_a", "ses_b"]);
  });

  it("parses transcripts with tool calls/results and keeps the newest entries", () => {
    const messages = [
      msg(1, "user", { time: { created: 1_000 }, text: "hello" }),
      assistant(2, [
        { type: "text", text: "answering" },
        {
          type: "tool",
          id: "call-1",
          name: "shell",
          state: { status: "completed", input: { command: "date" }, content: [{ type: "text", text: "now\n" }] },
          time: { created: 1_200, completed: 1_300 },
        },
      ]),
    ];
    const parsed = parseTranscript(messages);
    assert.deepEqual(
      parsed.entries.map((entry) => entry.role),
      ["user", "assistant", "toolCall", "toolResult"],
    );
    assert.equal(parsed.truncated, false);
    const clipped = parseTranscript(messages, 2);
    assert.equal(clipped.entries.length, 2);
    assert.equal(clipped.truncated, true);
    assert.equal(finalOutput(messages), "answering");
  });

  it("clips outputs without splitting a surrogate pair", () => {
    const clipped = clipOutput("😀".repeat(20), 5);
    assert.equal(clipped.truncated, true);
    assert.equal(clipped.content, "😀😀");
  });
});

describe("roster tree", () => {
  const base = (id: string, parentId: string | null): AgentSummary => ({
    id,
    parentId,
    agent: null,
    modelRole: null,
    resolvedModel: null,
    readOnly: null,
    status: "running",
    task: id,
    createdAtMs: null,
    endedAtMs: null,
    lastActivityAtMs: null,
    currentTool: null,
    currentToolIntent: null,
    toolCount: 0,
    requestCount: 0,
    tokensIn: null,
    tokensOut: null,
    contextTokens: null,
    costTotal: null,
    hasMd: false,
    hasJson: false,
    hasPatch: false,
    nested: [],
    activeSeconds: null,
    indicator: "runtime",
    error: null,
    spawnedInLatestBatch: false,
  });

  it("nests by parentId", () => {
    const rows = flattenAgentTree(
      buildAgentTree([base("root", null), base("child", "root"), base("grand", "child")]),
    );
    assert.deepEqual(
      rows.map((row) => [row.agent.id, row.depth]),
      [["root", 0], ["child", 1], ["grand", 2]],
    );
  });
});
