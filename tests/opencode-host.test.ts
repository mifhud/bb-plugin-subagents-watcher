// Host tests against a temporary OpenCode SQLite database.
// Run: npm test  (node:test + type stripping)
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, before, describe, it } from "node:test";
import { DatabaseSync } from "node:sqlite";

const tmp = await mkdtemp(join(tmpdir(), "opencode-subagents-"));
const dbFile = join(tmp, "opencode.db");
process.env.OPENCODE_DB = dbFile;

import host, { sweepIdleWatches } from "../src/host.ts";

type Handler = (input: unknown, context?: unknown) => Promise<unknown>;
const handlers = host.handlers as unknown as Record<string, Handler>;

const ROOT = "ses_root";
const CHILD_A = "ses_childA";
const CHILD_B = "ses_childB";
const GRAND = "ses_grand";
const LONER = "ses_loner";

const now = Date.now();

function createSchema() {
  const db = new DatabaseSync(dbFile);
  db.exec(`
    CREATE TABLE session_v2 (
      id TEXT PRIMARY KEY,
      parent_id TEXT,
      title TEXT,
      directory TEXT NOT NULL DEFAULT '',
      agent TEXT,
      model TEXT,
      cost REAL DEFAULT 0,
      tokens_input INTEGER DEFAULT 0,
      tokens_output INTEGER DEFAULT 0,
      tokens_reasoning INTEGER DEFAULT 0,
      tokens_cache_read INTEGER DEFAULT 0,
      tokens_cache_write INTEGER DEFAULT 0,
      time_created INTEGER NOT NULL,
      time_updated INTEGER NOT NULL,
      time_busy INTEGER,
      time_idle INTEGER,
      idle_outcome TEXT
    );
    CREATE TABLE session_message (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      type TEXT NOT NULL,
      data TEXT NOT NULL,
      time_created INTEGER NOT NULL
    );
  `);
  const insertSession = db.prepare(
    `INSERT INTO session_v2 (id, parent_id, title, directory, agent, model, cost, tokens_input, tokens_output, tokens_reasoning, tokens_cache_read, tokens_cache_write, time_created, time_updated, time_busy, time_idle, idle_outcome)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const model = JSON.stringify({ providerID: "opencode", id: "deepseek-v4.1-flash-free" });
  insertSession.run(ROOT, null, "Root", "/work", null, model, 0, 10, 10, 0, 0, 0, now - 60_000, now - 60_000, now - 60_000, now - 55_000, "succeeded");
  insertSession.run(CHILD_A, ROOT, "Running child", "/work", "general", model, 0.01, 100, 20, 5, 50, 0, now - 10_000, now - 500, now - 9_000, null, null);
  insertSession.run(CHILD_B, ROOT, "Failed child", "/work", "explore", model, 0.02, 200, 30, 0, 100, 0, now - 20_000, now - 15_000, now - 19_000, now - 15_000, "failed");
  insertSession.run(GRAND, CHILD_A, "Grandchild", "/work", "general", model, 0, 5, 2, 0, 0, 0, now - 8_000, now - 7_000, now - 8_000, now - 7_000, "succeeded");
  insertSession.run(LONER, null, "Unrelated root", "/other", null, model, 0, 0, 0, 0, 0, 0, now - 30_000, now - 30_000, now - 30_000, now - 29_000, "succeeded");

  const insertMessage = db.prepare(
    `INSERT INTO session_message (id, session_id, seq, type, data, time_created) VALUES (?, ?, ?, ?, ?, ?)`,
  );
  const add = (sessionId: string, seq: number, type: string, data: unknown, t: number) =>
    insertMessage.run(`${sessionId}_${seq}`, sessionId, seq, type, JSON.stringify(data), t);

  add(ROOT, 1, "assistant", {
    time: { created: now - 60_000 },
    content: [
      {
        type: "tool",
        name: "subagent",
        state: {
          status: "completed",
          input: { agent: "general", description: "Running child" },
          metadata: { sessionID: CHILD_A },
          content: [{ type: "text", text: "working (sessionID: ses_childA)" }],
        },
      },
      {
        type: "tool",
        name: "subagent",
        state: {
          status: "completed",
          input: { agent: "explore", description: "Failed child" },
          metadata: { sessionID: CHILD_B },
          content: [],
        },
      },
    ],
  }, now - 60_000);
  add(CHILD_A, 1, "user", { time: { created: now - 10_000 }, text: "You are a subagent spawned by another session.\nDo work" }, now - 10_000);
  add(CHILD_A, 2, "assistant", {
    time: { created: now - 9_000 },
    agent: "general",
    model: { providerID: "opencode", id: "deepseek-v4.1-flash-free" },
    tokens: { input: 10, output: 2, reasoning: 1, cache: { read: 40, write: 0 } },
    content: [
      { type: "text", text: "partial answer" },
      { type: "tool", name: "shell", state: { status: "running", input: { command: "sleep 100" } }, time: { created: now - 8_500 } },
    ],
  }, now - 9_000);
  add(CHILD_B, 1, "assistant", {
    time: { created: now - 19_000, completed: now - 15_000 },
    agent: "explore",
    content: [{ type: "text", text: "failed answer" }],
    finish: "error",
  }, now - 19_000);
  add(CHILD_B, 2, "idle", { time: { created: now - 15_000 }, outcome: "failed" }, now - 15_000);
  add(GRAND, 1, "assistant", {
    time: { created: now - 7_500, completed: now - 7_000 },
    agent: "general",
    content: [{ type: "text", text: "grand answer" }],
  }, now - 7_500);
  add(GRAND, 2, "idle", { time: { created: now - 7_000 }, outcome: "succeeded" }, now - 7_000);
  db.close();
}

type Event =
  | { kind: "changed"; changes: Array<{ path: string; type: "update" }> }
  | { kind: "rescan-required" }
  | { kind: "watch-error"; message: string };

function fakeContext() {
  const state = {
    watches: 0,
    disposedWatches: 0,
    leases: 0,
    releasedLeases: 0,
    listener: null as ((event: Event) => Promise<void> | void) | null,
    signals: [] as Array<{ name: string; payload: { dbPath: string; paths: string[] } }>,
  };
  const context = {
    experimental_watch: async (_options: unknown, listener: (event: Event) => Promise<void> | void) => {
      state.watches += 1;
      state.listener = listener;
      return {
        dispose: async () => {
          state.disposedWatches += 1;
        },
      };
    },
    experimental_retainWorker: () => {
      state.leases += 1;
      return {
        dispose: async () => {
          state.releasedLeases += 1;
        },
      };
    },
    experimental_emitSignal: async (name: string, payload: { dbPath: string; paths: string[] }) => {
      state.signals.push({ name, payload });
    },
  };
  return { state, context };
}

before(() => {
  createSchema();
});
afterEach(async () => {
  await host.dispose?.();
});
after(async () => {
  await rm(tmp, { recursive: true, force: true });
});

describe("opencode host", () => {
  it("lists descendants with status, progress, tokens and latest-batch flag", async () => {
    const { context } = fakeContext();
    const result = (await handlers.opencode_agents_list!({ sessionId: ROOT }, context)) as {
      agents: Array<{
        id: string;
        parentId: string | null;
        status: string;
        currentTool: string | null;
        currentToolIntent: string | null;
        task: string;
        tokensIn: number;
        tokensOut: number;
        contextTokens: number;
        spawnedInLatestBatch: boolean;
        nested: string[];
      }>;
    };
    const byId = new Map(result.agents.map((agent) => [agent.id, agent]));
    assert.deepEqual([...byId.keys()].sort(), [CHILD_A, CHILD_B, GRAND]);
    const running = byId.get(CHILD_A)!;
    assert.equal(running.status, "running");
    assert.equal(running.currentTool, "shell");
    assert.equal(running.currentToolIntent, "sleep 100");
    assert.equal(running.tokensIn, 150);
    assert.equal(running.tokensOut, 25);
    assert.equal(running.contextTokens, 50);
    assert.equal(running.spawnedInLatestBatch, true);
    assert.deepEqual(running.nested, [GRAND]);
    assert.equal(byId.get(CHILD_B)!.status, "failed");
    assert.equal(byId.get(GRAND)!.parentId, CHILD_A);
    assert.equal(byId.get(GRAND)!.status, "finished");
  });

  it("reads a subagent transcript and final output, and rejects outside sessions", async () => {
    const { context } = fakeContext();
    const transcript = (await handlers.opencode_agent_transcript!(
      { sessionId: ROOT, agentId: CHILD_A },
      context,
    )) as { entries: Array<{ role: string; toolName: string | null }> };
    assert.deepEqual(
      transcript.entries.map((entry) => entry.role),
      ["user", "assistant", "toolCall"],
    );
    const output = (await handlers.opencode_agent_output!({ sessionId: ROOT, agentId: GRAND }, context)) as {
      content: string;
      kind: string;
    };
    assert.equal(output.kind, "md");
    assert.equal(output.content, "grand answer");
    await assert.rejects(
      () => handlers.opencode_agent_transcript!({ sessionId: ROOT, agentId: LONER }),
      /not a subagent/,
    );
    await assert.rejects(
      () => handlers.opencode_agents_list!({ sessionId: "ses_missing" }, context),
      /not found/,
    );
  });

  it("lists root sessions with descendant counts", async () => {
    const { context } = fakeContext();
    void context;
    const result = (await handlers.opencode_sessions_list!({ limit: 10 })) as {
      sessions: Array<{ sessionUuid: string; agentCount: number; sessionFile: string }>;
    };
    const byId = new Map(result.sessions.map((session) => [session.sessionUuid, session]));
    assert.equal(byId.get(ROOT)!.agentCount, 3);
    assert.equal(byId.get(LONER)!.agentCount, 0);
    assert.equal(byId.get(ROOT)!.sessionFile, dbFile);
  });

  it("emits changed signals for the database and its WAL, ignoring other files", async () => {
    const { state, context } = fakeContext();
    await handlers.opencode_agents_list!({ sessionId: ROOT }, context);
    assert.equal(state.watches, 1);
    await state.listener!({
      kind: "changed",
      changes: [
        { path: join(tmp, "opencode.db-wal"), type: "update" },
        { path: join(tmp, "unrelated.txt"), type: "update" },
      ],
    });
    assert.equal(state.signals.length, 1);
    assert.deepEqual(state.signals[0]!.payload.paths, [join(tmp, "opencode.db-wal")]);
    await state.listener!({ kind: "rescan-required" });
    assert.equal(state.signals.length, 2);
    assert.deepEqual(state.signals[1]!.payload.paths, []);
  });

  it("sweeps an idle watch and releases its subscription and lease", async () => {
    const { state, context } = fakeContext();
    await handlers.opencode_agents_list!({ sessionId: ROOT }, context);
    await sweepIdleWatches(Date.now() + 6 * 60_000);
    assert.equal(state.disposedWatches, 1);
    assert.equal(state.releasedLeases, 1);
  });
});
