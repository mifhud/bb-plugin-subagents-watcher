// Server-entry tests for the merged OMP + OpenCode plugin: binding, settings
// toggles, RPC routing, realtime relay, CLI, tools and injection.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import plugin from "../server.ts";

const OMP_UUID = "11111111-1111-1111-1111-111111111111";
const OMP_DIR = "/sessions/-ws/2026-01-01T00-00-00-000Z_" + OMP_UUID;
const OC_SESSION = "ses_d6955e542ffeiFjWzhE0QJ6tAV";
const OC_CHILD = "ses_d695512b8ffe1RY1nQ8m621cxy";

const agentRow = (id: string, parentId: string | null = null) => ({
  id,
  parentId,
  agent: "general",
  modelRole: null,
  resolvedModel: "opencode/model",
  readOnly: null,
  status: "running",
  task: `task of ${id}`,
  createdAtMs: null,
  endedAtMs: null,
  lastActivityAtMs: null,
  currentTool: null,
  currentToolIntent: null,
  toolCount: 2,
  requestCount: 1,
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

type HostCall = { method: string; input: Record<string, unknown>; hostId: string };

async function setup() {
  const world = {
    identity: new Map<string, string>([
      ["th_omp", OMP_UUID],
      ["th_oc", OC_SESSION],
    ]),
    hostOf: new Map<string, string>([
      ["th_omp", "host-1"],
      ["th_oc", "host-1"],
    ]),
    provider: new Map<string, string>([
      ["th_omp", "acp-omp"],
      ["th_oc", "acp-opencode"],
    ]),
    sent: [] as Array<{ threadId: string; text: string }>,
    hostCalls: [] as HostCall[],
    ompSessions: [
      { dir: "-ws", sessionUuid: "2026-01-01T00-00-00-000Z_" + OMP_UUID, sessionFile: "/s/a.jsonl", artifactsDir: OMP_DIR, lastModifiedAtMs: 2000, agentCount: 2 },
    ],
    ocSessions: [
      { dir: "/work", sessionUuid: OC_SESSION, sessionFile: "/data/opencode.db", lastModifiedAtMs: 1000, agentCount: 3 },
    ],
  };
  const { bb, harness } = createFakePluginHost({
    pluginId: "subagents-watcher",
    sdk: {
      threads: {
        get: async ({ threadId }: { threadId: string }) =>
          makeThreadResponse({
            id: threadId,
            providerId: world.provider.get(threadId) ?? "acp-omp",
            environmentId: `env-${threadId}`,
          }),
        list: async () =>
          [...world.provider.keys()].map((id) =>
            makeThreadResponse({ id, providerId: world.provider.get(id)!, environmentId: `env-${id}` }),
          ),
        events: {
          list: async ({ threadId }: { threadId: string }) => {
            const sessionId = world.identity.get(threadId);
            return sessionId === undefined
              ? []
              : [{ type: "thread/identity", threadId, data: { providerThreadId: sessionId } }];
          },
        },
        send: async ({ threadId, input }: { threadId: string; input: Array<{ text: string }> }) => {
          world.sent.push({ threadId, text: input[0]!.text });
          return { delivery: "sent" };
        },
      },
      environments: {
        get: async ({ environmentId }: { environmentId: string }) => ({
          hostId: world.hostOf.get(environmentId.slice("env-".length)) ?? "",
          path: "/work",
        }),
      },
      system: { config: async () => ({ primaryHostId: "host-primary" }) },
      hosts: { list: async () => [] },
    },
    experimental_callHostRpc: async ({
      method,
      input,
      hostId,
    }: {
      method: string;
      input: Record<string, unknown>;
      hostId: string;
    }) => {
      world.hostCalls.push({ method, input, hostId });
      switch (method) {
        case "omp_hostInfo":
          return { sessionsRoot: "/sessions", exists: true };
        case "opencode_hostInfo":
          return { dbPath: "/data/opencode.db", exists: true };
        case "omp_session_find":
          return { artifactsDir: OMP_DIR };
        case "omp_sessions_list":
          return { sessions: world.ompSessions };
        case "opencode_sessions_list":
          return { sessions: world.ocSessions };
        case "omp_agents_list":
          return { agents: [agentRow("Alpha"), agentRow("Beta")] };
        case "opencode_agents_list":
          return { agents: [agentRow(OC_CHILD, OC_SESSION)] };
        case "omp_agent_transcript":
        case "opencode_agent_transcript":
          return {
            entries: [
              { t: 1, role: "assistant", summary: "hello there", text: "hello there", toolName: null, intent: null, tokensIn: null, tokensOut: null, costTotal: null, model: null },
            ],
            truncated: false,
          };
        case "omp_agent_output":
          return { kind: "md", content: `omp output of ${String(input.agentId)}`, truncated: false };
        case "opencode_agent_output":
          return { kind: "md", content: `oc output of ${String(input.agentId)}`, truncated: false };
        case "omp_agent_patch":
          return { content: "diff", truncated: false };
        default:
          throw new Error(`unexpected host method ${method}`);
      }
    },
  } as never);
  await plugin(bb);
  const calls = (method: string) => world.hostCalls.filter((call) => call.method === method);
  return { harness, world, calls };
}

describe("merged providers and settings", () => {
  it("routes OMP threads to OMP host methods and OpenCode threads to OpenCode ones", async () => {
    const { harness, calls } = await setup();
    const omp = (await harness.behavior.callRpc("agents_list", { threadId: "th_omp" })) as {
      provider: string;
      sessionUuid: string;
      agents: unknown[];
    };
    const oc = (await harness.behavior.callRpc("agents_list", { threadId: "th_oc" })) as {
      provider: string;
      sessionUuid: string;
      agents: Array<{ parentId: string | null }>;
    };
    assert.equal(omp.provider, "omp");
    assert.equal(omp.sessionUuid, OMP_UUID);
    assert.equal(omp.agents.length, 2);
    assert.equal(oc.provider, "opencode");
    assert.equal(oc.sessionUuid, OC_SESSION);
    assert.equal(oc.agents[0]?.parentId, OC_SESSION);
    assert.equal(calls("omp_session_find").length, 1);
    assert.ok(calls("omp_agents_list").every((call) => call.input.artifactsDir === OMP_DIR));
    assert.ok(calls("opencode_agents_list").every((call) => call.input.sessionId === OC_SESSION));
  });

  it("ompEnabled=false hides OMP threads while OpenCode stays on, and vice versa", async () => {
    const { harness } = await setup();
    await harness.behavior.setSettings({ ompEnabled: false });
    const ompOff = (await harness.behavior.callRpc("agents_list", { threadId: "th_omp" })) as {
      provider: string | null;
      sessionUuid: string | null;
      agents: unknown[];
    };
    assert.equal(ompOff.provider, null);
    assert.equal(ompOff.sessionUuid, null);
    assert.deepEqual(ompOff.agents, []);
    const ocOn = (await harness.behavior.callRpc("agents_list", { threadId: "th_oc" })) as { provider: string };
    assert.equal(ocOn.provider, "opencode");
    await assert.rejects(
      () => harness.behavior.callRpc("agent_output", { threadId: "th_omp", agentId: "Alpha" }),
      /not an enabled/,
    );

    await harness.behavior.setSettings({ ompEnabled: true, opencodeEnabled: false });
    const ompOn = (await harness.behavior.callRpc("agents_list", { threadId: "th_omp" })) as { provider: string };
    assert.equal(ompOn.provider, "omp");
    const ocOff = (await harness.behavior.callRpc("agents_list", { threadId: "th_oc" })) as { provider: string | null };
    assert.equal(ocOff.provider, null);
    await assert.rejects(
      () => harness.behavior.callRpc("agent_output", { threadId: "th_oc", agentId: OC_CHILD }),
      /not an enabled/,
    );
  });

  it("sessions_list can be filtered by provider and omits disabled providers", async () => {
    const { harness } = await setup();
    const all = (await harness.behavior.callRpc("sessions_list", { projectId: null })) as {
      sessions: Array<{ provider: string; sessionUuid: string }>;
      total: number;
    };
    assert.deepEqual(
      all.sessions.map((s) => [s.provider, s.sessionUuid]),
      [
        ["omp", "2026-01-01T00-00-00-000Z_" + OMP_UUID],
        ["opencode", OC_SESSION],
      ],
    );
    const onlyOc = (await harness.behavior.callRpc("sessions_list", { projectId: null, provider: "opencode" })) as {
      sessions: Array<{ provider: string; sessionUuid: string }>;
    };
    assert.deepEqual(onlyOc.sessions.map((s) => [s.provider, s.sessionUuid]), [["opencode", OC_SESSION]]);
    const onlyOmp = (await harness.behavior.callRpc("sessions_list", { projectId: null, provider: "omp" })) as {
      sessions: Array<{ provider: string }>;
    };
    assert.deepEqual(onlyOmp.sessions.map((s) => s.provider), ["omp"]);
    await harness.behavior.setSettings({ opencodeEnabled: false });
    const afterDisable = (await harness.behavior.callRpc("sessions_list", { projectId: null })) as {
      sessions: Array<{ provider: string }>;
    };
    assert.deepEqual(afterDisable.sessions.map((s) => s.provider), ["omp"]);
    const disabledFilter = (await harness.behavior.callRpc("sessions_list", { projectId: null, provider: "opencode" })) as {
      sessions: Array<{ provider: string }>;
    };
    assert.deepEqual(disabledFilter.sessions, []);
  });

  it("transcript, output and patch route by provider", async () => {
    const { harness } = await setup();
    const ocOut = await harness.behavior.callRpc("agent_output", { threadId: "th_oc", agentId: OC_CHILD });
    assert.deepEqual(ocOut, { kind: "md", content: `oc output of ${OC_CHILD}`, truncated: false });
    const ompOut = await harness.behavior.callRpc("agent_output", { threadId: "th_omp", agentId: "Alpha" });
    assert.deepEqual(ompOut, { kind: "md", content: "omp output of Alpha", truncated: false });
    const patch = await harness.behavior.callRpc("agent_patch", { threadId: "th_omp", agentId: "Alpha" });
    assert.deepEqual(patch, { content: "diff", truncated: false });
    await assert.rejects(
      () => harness.behavior.callRpc("agent_patch", { threadId: "th_oc", agentId: OC_CHILD }),
      /only available for OMP/,
    );
  });

  it("relays both host signals to the agents-changed channel with provider info", async () => {
    const { harness } = await setup();
    await harness.behavior.experimental_emitHostSignal("host-1", "omp_changed", {
      sessionUuid: OMP_UUID,
      paths: ["/x/Alpha.jsonl"],
    });
    await harness.behavior.experimental_emitHostSignal("host-1", "opencode_changed", {
      dbPath: "/data/opencode.db",
      paths: ["/data/opencode.db-wal"],
    });
    assert.deepEqual(harness.realtimeSignals, [
      { channel: "agents-changed", payload: { provider: "omp", sessionUuid: OMP_UUID } },
      { channel: "agents-changed", payload: { provider: "opencode", sessionUuid: "" } },
    ]);
  });
});

describe("injection", () => {
  it("wraps addressed OMP messages with write agent:// and OpenCode with subagent sessionID", async () => {
    const { harness, world } = await setup();
    await harness.behavior.callRpc("agent_inject", { threadId: "th_omp", text: "check tests", agentId: "Alpha" });
    assert.match(world.sent[0]!.text, /write agent:\/\/Alpha/);
    assert.ok(world.sent[0]!.text.endsWith("\n\ncheck tests"));
    await harness.behavior.callRpc("agent_inject", { threadId: "th_oc", text: "check tests", agentId: OC_CHILD });
    assert.match(world.sent[1]!.text, new RegExp(`sessionID: "${OC_CHILD}"`));
    assert.ok(world.sent[1]!.text.endsWith("\n\ncheck tests"));
  });

  it("unaddressed messages go verbatim", async () => {
    const { harness, world } = await setup();
    await harness.behavior.callRpc("agent_inject", { threadId: "th_oc", text: "  hello  " });
    assert.deepEqual(world.sent, [{ threadId: "th_oc", text: "hello" }]);
  });
});

describe("CLI and tools", () => {
  it("has one CLI registration with list/agents/transcript/output/inject", async () => {
    const { harness } = await setup();
    assert.equal(harness.registrations.cli?.name, "subagents-watcher");
    const commandNames = (harness.registrations.cli?.commands ?? []).map(
      (command: { name: string }) => command.name,
    );
    assert.deepEqual(commandNames, ["list", "agents", "transcript", "output", "inject"]);
  });

  it("defines ompEnabled and opencodeEnabled settings, both default true", async () => {
    const { harness } = await setup();
    const descriptors = harness.registrations.settingsDescriptors;
    assert.equal(descriptors.ompEnabled?.type, "boolean");
    assert.equal(descriptors.ompEnabled?.default, true);
    assert.equal(descriptors.opencodeEnabled?.type, "boolean");
    assert.equal(descriptors.opencodeEnabled?.default, true);
  });

  it("CLI inject works for both providers and --agent uses the right wrapper", async () => {
    const { harness, world } = await setup();
    const result = await harness.behavior.runCli(["inject", "--agent", OC_CHILD, "th_oc", "hello", "--json"]);
    assert.equal(result.exitCode, 0);
    assert.match(world.sent[0]!.text, new RegExp(`sessionID: "${OC_CHILD}"`));
    assert.ok(world.sent[0]!.text.endsWith("\n\nhello --json"));
  });

  it("CLI agents lists each provider's roster", async () => {
    const { harness } = await setup();
    const omp = await harness.behavior.runCli(["agents", "th_omp"]);
    assert.equal(omp.exitCode, 0);
    assert.match(omp.stdout ?? "", /Alpha/);
    const oc = await harness.behavior.runCli(["--json", "agents", "th_oc"]);
    assert.equal(oc.exitCode, 0);
    assert.equal((JSON.parse(oc.stdout ?? "") as unknown[]).length, 1);
  });

  it("registers all four read-only agent tools", async () => {
    const { harness } = await setup();
    const names = harness.registrations.agentTools.map((tool: { name: string }) => tool.name).sort();
    assert.deepEqual(names, [
      "omp_subagent_read",
      "omp_subagents_roster",
      "opencode_subagent_read",
      "opencode_subagents_roster",
    ]);
  });
});
