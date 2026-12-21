// bb-plugin-subagents-watcher — the bb.server entry.
//
// Watches subagents of both OMP (`acp-omp`) and OpenCode (`acp-opencode`)
// threads. Each provider is mapped from its BB thread through `thread/identity`
// and can be enabled or disabled independently in plugin settings. All data
// reads go through this plugin's bb.host entry; nothing here touches `node:fs`.
import {
  defineRpcContract,
  type BbPluginApi,
} from "@get-bb/plugin-sdk";
import { z } from "zod";
import {
  agentIdSchema,
  agentSummarySchema,
  providerSchema,
  sessionSummarySchema,
  transcriptEntrySchema,
  hostContract,
  hostSignals,
  type AgentSummary,
  type HostSessionsListResult,
  type OpenCodeHostSessionsListResult,
  type SessionSummary,
  type SubagentProvider,
} from "./src/contract.ts";
import { clipReport, rosterText, transcriptText } from "./src/text-report.ts";

const OMP_PROVIDER_ID = "acp-omp";
const OPENCODE_PROVIDER_ID = "acp-opencode";
const REALTIME_CHANGED = "agents-changed";

// ---- Frontend RPC contract --------------------------------------------------

export const rpcContract = defineRpcContract({
  agents_list: {
    input: z.object({ threadId: z.string().min(1) }),
    output: z.object({
      provider: providerSchema.nullable(),
      sessionUuid: z.string().nullable(),
      artifactsDir: z.string().nullable(),
      hostId: z.string().nullable(),
      agents: z.array(agentSummarySchema),
    }),
  },
  agent_transcript: {
    input: z.object({
      threadId: z.string().min(1),
      agentId: agentIdSchema,
    }),
    output: z.object({
      entries: z.array(transcriptEntrySchema),
      truncated: z.boolean(),
    }),
  },
  agent_output: {
    input: z.object({
      threadId: z.string().min(1),
      agentId: agentIdSchema,
    }),
    output: z.object({
      kind: z.enum(["md", "json"]),
      content: z.string(),
      truncated: z.boolean(),
    }),
  },
  agent_patch: {
    input: z.object({
      threadId: z.string().min(1),
      agentId: agentIdSchema,
    }),
    output: z.object({
      content: z.string(),
      truncated: z.boolean(),
    }),
  },
  agent_inject: {
    input: z.object({
      threadId: z.string().min(1),
      text: z.string().trim().min(1).max(8000),
      agentId: agentIdSchema.nullable().optional(),
    }),
    output: z.object({
      delivery: z.enum(["sent", "queued"]),
    }),
  },
  sessions_list: {
    input: z.object({
      projectId: z.string().nullable(),
      provider: providerSchema.nullable().optional(),
    }),
    output: z.object({
      sessions: z.array(sessionSummarySchema),
      total: z.number().int().min(0),
    }),
  },
  hostStatus: {
    input: z.object({ threadId: z.string().nullable() }),
    output: z.object({
      provider: providerSchema.nullable(),
      sessionsRoot: z.string().nullable(),
      dbPath: z.string().nullable(),
      exists: z.boolean(),
      error: z.string().nullable(),
    }),
  },
});

// ---- thread → session binding ------------------------------------------------

type OmpBinding = {
  provider: "omp";
  sessionUuid: string;
  hostId: string;
  artifactsDir: string | null;
  identityStale: boolean;
};

type OpenCodeBinding = {
  provider: "opencode";
  sessionId: string;
  hostId: string;
  identityStale: boolean;
};

type Binding = OmpBinding | OpenCodeBinding;

type OmpLocated = { hostId: string; sessionUuid: string; artifactsDir: string };

const MAX_TOOL_CHARS = 20_000;

function ompAddressedMessage(agentId: string, text: string): string {
  return [
    `Forward the message below to your live subagent \`${agentId}\`: send it with \`write agent://${agentId}\`. Do not act on it yourself.`,
    "",
    text,
  ].join("\n");
}

function opencodeAddressedMessage(agentId: string, text: string): string {
  return [
    `Forward the message below to your live subagent \`${agentId}\`: call the \`subagent\` tool with \`sessionID: "${agentId}"\` (and a short \`description\`, the subagent's \`agent\`, and this message as \`prompt\`). Do not act on it yourself.`,
    "",
    text,
  ].join("\n");
}

export default async function plugin(bb: BbPluginApi) {
  bb.log.info("loaded");

  const settings = bb.settings.define({
    ompEnabled: {
      type: "boolean",
      label: "Enable OMP subagents",
      description: "Watch subagents of OMP (acp-omp) threads. Off hides the roster, commands, CLI routes and tools for OMP.",
      default: true,
    },
    opencodeEnabled: {
      type: "boolean",
      label: "Enable OpenCode subagents",
      description: "Watch subagents of OpenCode (acp-opencode) threads. Off hides the roster, commands, CLI routes and tools for OpenCode.",
      default: true,
    },
    maxAgentsPerThread: {
      type: "number",
      label: "Max agents per roster",
      default: 200,
      experimental_schema: z.number().int().min(10).max(500),
    },
  });
  let { ompEnabled, opencodeEnabled, maxAgentsPerThread } = await settings.get();
  settings.onChange((next) => {
    const ompWas = ompEnabled;
    const opencodeWas = opencodeEnabled;
    ompEnabled = next.ompEnabled;
    opencodeEnabled = next.opencodeEnabled;
    maxAgentsPerThread = next.maxAgentsPerThread;
    if (ompWas !== ompEnabled || opencodeWas !== opencodeEnabled) {
      for (const [threadId, binding] of bindings) {
        if (binding.provider === "omp" && !ompEnabled) bindings.delete(threadId);
        if (binding.provider === "opencode" && !opencodeEnabled) bindings.delete(threadId);
      }
    }
  });

  const host = bb.hosts.experimental_client({
    contract: hostContract,
    experimental_signals: hostSignals,
  });

  host.experimental_onSignal("omp_changed", ({ payload }) => {
    bb.realtime.publish(REALTIME_CHANGED, {
      provider: "omp",
      sessionUuid: payload.sessionUuid,
    });
  });
  host.experimental_onSignal("opencode_changed", ({ payload }) => {
    bb.realtime.publish(REALTIME_CHANGED, {
      provider: "opencode",
      sessionUuid: "",
    });
  });

  /** threadId -> resolved binding. Per plugin load, so a reload starts clean. */
  const bindings = new Map<string, Binding>();

  bb.events.on("experimental_thread.events", ({ thread }) => {
    const binding = bindings.get(thread.id);
    if (binding !== undefined) binding.identityStale = true;
  });

  async function resolveThread(
    threadId: string,
  ): Promise<{ hostId: string; environmentPath: string | null } | null> {
    const detail = await bb.sdk.threads.get({ threadId });
    const { environmentId } = detail;
    if (environmentId === null) return null;
    const environment = await bb.sdk.environments.get({ environmentId });
    return {
      hostId: environment.hostId,
      environmentPath: environment.path ?? null,
    };
  }

  async function latestIdentity(threadId: string): Promise<string | undefined> {
    const events = await bb.sdk.threads.events.list({
      threadId,
      types: ["thread/identity"],
      order: "desc",
      limit: "1",
    });
    const identity = events[0];
    return identity !== undefined && identity.type === "thread/identity"
      ? identity.data.providerThreadId
      : undefined;
  }

  function providerEnabled(provider: SubagentProvider): boolean {
    return provider === "omp" ? ompEnabled : opencodeEnabled;
  }

  async function resolveBinding(threadId: string): Promise<Binding | null> {
    const cached = bindings.get(threadId);
    if (cached) {
      if (!providerEnabled(cached.provider)) {
        bindings.delete(threadId);
        return null;
      }
      if (!cached.identityStale) return cached;
      const providerThreadId = cached.provider === "omp" ? cached.sessionUuid : cached.sessionId;
      if ((await latestIdentity(threadId)) === providerThreadId) {
        cached.identityStale = false;
        return cached;
      }
      bindings.delete(threadId);
    }
    const detail = await bb.sdk.threads.get({ threadId });
    const provider: SubagentProvider | null =
      detail.providerId === OMP_PROVIDER_ID
        ? "omp"
        : detail.providerId === OPENCODE_PROVIDER_ID
          ? "opencode"
          : null;
    if (provider === null || !providerEnabled(provider)) return null;
    const sessionId = await latestIdentity(threadId);
    const env = await resolveThread(threadId);
    if (sessionId === undefined || env === null || env.hostId === "") {
      bb.log.warn(
        `no binding for ${threadId}: provider=${provider} session=${String(sessionId)} host=${String(env?.hostId ?? null)}`,
      );
      return null;
    }
    const binding: Binding =
      provider === "omp"
        ? { provider: "omp", sessionUuid: sessionId, hostId: env.hostId, artifactsDir: null, identityStale: false }
        : { provider: "opencode", sessionId, hostId: env.hostId, identityStale: false };
    bindings.set(threadId, binding);
    return binding;
  }

  async function findOmpArtifactsDir(binding: OmpBinding): Promise<string | null> {
    const { artifactsDir } = await host.call(
      "omp_session_find",
      { uuid: binding.sessionUuid },
      { hostId: binding.hostId, timeoutMs: 30000 },
    );
    return artifactsDir;
  }

  async function locateOmp(
    threadId: string,
  ): Promise<{ located: OmpLocated | null; fromCache: boolean } | null> {
    const before = bindings.get(threadId);
    const binding = await resolveBinding(threadId);
    if (binding === null || binding.provider !== "omp") return null;
    const fromCache = before === binding;
    if (binding.artifactsDir === null) {
      const found = await findOmpArtifactsDir(binding);
      if (found === null) return { located: null, fromCache };
      binding.artifactsDir = found;
    }
    return {
      located: {
        hostId: binding.hostId,
        sessionUuid: binding.sessionUuid,
        artifactsDir: binding.artifactsDir,
      },
      fromCache,
    };
  }

  async function onOmpThread<T>(
    threadId: string,
    run: (located: OmpLocated) => Promise<T>,
  ): Promise<T | null> {
    const first = await locateOmp(threadId);
    if (first === null) return null;
    if (first.located === null) {
      if (!first.fromCache) return null;
      bindings.delete(threadId);
      const retry = await locateOmp(threadId);
      return retry?.located == null ? null : run(retry.located);
    }
    try {
      return await run(first.located);
    } catch (error) {
      if (!first.fromCache) throw error;
      bindings.delete(threadId);
      const retry = await locateOmp(threadId);
      if (retry?.located == null || retry.located.artifactsDir === first.located.artifactsDir) {
        throw error;
      }
      return run(retry.located);
    }
  }

  const notEnabled = (threadId: string) =>
    new Error(`Thread ${threadId} is not an enabled OMP or OpenCode session`);

  const agentsList = async (threadId: string) => {
    const binding = await resolveBinding(threadId);
    if (binding === null) {
      return {
        provider: null,
        sessionUuid: null,
        artifactsDir: null,
        hostId: null,
        agents: [] satisfies AgentSummary[],
      };
    }
    if (binding.provider === "omp") {
      const result = await onOmpThread(threadId, async (located) => ({
        located,
        agents: (
          await host.call(
            "omp_agents_list",
            { artifactsDir: located.artifactsDir },
            { hostId: located.hostId, timeoutMs: 30000 },
          )
        ).agents,
      }));
      if (result === null) {
        const current = await resolveBinding(threadId);
        if (current === null || current.provider !== "omp") {
          return { provider: null, sessionUuid: null, artifactsDir: null, hostId: null, agents: [] };
        }
        return {
          provider: "omp" as const,
          sessionUuid: current.sessionUuid,
          artifactsDir: null,
          hostId: current.hostId,
          agents: [] satisfies AgentSummary[],
        };
      }
      return {
        provider: "omp" as const,
        sessionUuid: result.located.sessionUuid,
        artifactsDir: result.located.artifactsDir,
        hostId: result.located.hostId,
        agents: result.agents.slice(0, maxAgentsPerThread),
      };
    }
    const result = await host.call(
      "opencode_agents_list",
      { sessionId: binding.sessionId },
      { hostId: binding.hostId, timeoutMs: 30000 },
    );
    return {
      provider: "opencode" as const,
      sessionUuid: binding.sessionId,
      artifactsDir: null,
      hostId: binding.hostId,
      agents: result.agents.slice(0, maxAgentsPerThread),
    };
  };

  async function requireBinding(threadId: string): Promise<Binding> {
    const binding = await resolveBinding(threadId);
    if (binding === null) throw notEnabled(threadId);
    return binding;
  }

  const agentTranscript = async (threadId: string, agentId: string) => {
    const binding = await requireBinding(threadId);
    if (binding.provider === "opencode") {
      return host.call(
        "opencode_agent_transcript",
        { sessionId: binding.sessionId, agentId },
        { hostId: binding.hostId, timeoutMs: 30000 },
      );
    }
    const result = await onOmpThread(threadId, (located) =>
      host.call(
        "omp_agent_transcript",
        { artifactsDir: located.artifactsDir, agentId },
        { hostId: located.hostId, timeoutMs: 30000 },
      ),
    );
    if (result === null) throw notEnabled(threadId);
    return result;
  };

  const agentOutput = async (threadId: string, agentId: string) => {
    const binding = await requireBinding(threadId);
    if (binding.provider === "opencode") {
      return host.call(
        "opencode_agent_output",
        { sessionId: binding.sessionId, agentId },
        { hostId: binding.hostId, timeoutMs: 30000 },
      );
    }
    const result = await onOmpThread(threadId, (located) =>
      host.call(
        "omp_agent_output",
        { artifactsDir: located.artifactsDir, agentId },
        { hostId: located.hostId, timeoutMs: 30000 },
      ),
    );
    if (result === null) throw notEnabled(threadId);
    return result;
  };

  const agentPatch = async (threadId: string, agentId: string) => {
    const binding = await requireBinding(threadId);
    if (binding.provider !== "omp") throw new Error("Patch artifacts are only available for OMP subagents");
    const result = await onOmpThread(threadId, (located) =>
      host.call(
        "omp_agent_patch",
        { artifactsDir: located.artifactsDir, agentId },
        { hostId: located.hostId, timeoutMs: 30000 },
      ),
    );
    if (result === null) throw notEnabled(threadId);
    return result;
  };

  const agentInject = async (
    threadId: string,
    text: string,
    agentId: string | null | undefined,
  ) => {
    const addressee =
      agentId === null || agentId === undefined ? null : agentIdSchema.parse(agentId);
    const binding = await requireBinding(threadId);
    const body =
      addressee === null
        ? text
        : binding.provider === "omp"
          ? ompAddressedMessage(addressee, text)
          : opencodeAddressedMessage(addressee, text);
    const result = await bb.sdk.threads.send({
      threadId,
      mode: "auto",
      input: [{ type: "text", text: body, mentions: [] }],
    });
    return { delivery: result.delivery };
  };

  async function sessionsList(projectId: string | null, providerFilter: SubagentProvider | null) {
    const threads = (
      await bb.sdk.threads.list({
        ...(projectId === null ? {} : { projectId }),
        limit: 200,
      })
    ).filter((thread) => {
      if (thread.providerId === OMP_PROVIDER_ID) {
        return ompEnabled && (providerFilter === null || providerFilter === "omp");
      }
      if (thread.providerId === OPENCODE_PROVIDER_ID) {
        return opencodeEnabled && (providerFilter === null || providerFilter === "opencode");
      }
      return false;
    });
    const bound: Array<{ thread: (typeof threads)[number]; binding: Binding }> = [];
    const queue = [...threads];
    await Promise.all(
      Array.from({ length: Math.min(6, queue.length) }, async () => {
        for (let thread = queue.shift(); thread; thread = queue.shift()) {
          const binding = await resolveBinding(thread.id);
          if (binding !== null) bound.push({ thread, binding });
        }
      }),
    );
    const ompHostIds = [...new Set(bound.filter(({ binding }) => binding.provider === "omp").map(({ binding }) => binding.hostId))];
    const ocHostIds = [...new Set(bound.filter(({ binding }) => binding.provider === "opencode").map(({ binding }) => binding.hostId))];
    const ompListings = new Map<string, HostSessionsListResult["sessions"]>();
    const ocListings = new Map<string, OpenCodeHostSessionsListResult["sessions"]>();
    await Promise.all([
      ...ompHostIds.map(async (hostId) => {
        const list = await host.call("omp_sessions_list", { limit: 200 }, { hostId, timeoutMs: 30000 });
        ompListings.set(hostId, list.sessions);
      }),
      ...ocHostIds.map(async (hostId) => {
        const list = await host.call("opencode_sessions_list", { limit: 200 }, { hostId, timeoutMs: 30000 });
        ocListings.set(hostId, list.sessions);
      }),
    ]);
    const sessions: SessionSummary[] = [];
    for (const { thread, binding } of bound) {
      if (binding.provider === "omp") {
        const match = ompListings
          .get(binding.hostId)
          ?.find((session) => session.sessionUuid.endsWith(`_${binding.sessionUuid}`));
        if (match === undefined) continue;
        sessions.push({
          provider: "omp",
          dir: match.dir,
          sessionUuid: match.sessionUuid,
          sessionFile: match.sessionFile,
          threadId: thread.id,
          title: thread.title ?? null,
          lastModifiedAt: match.lastModifiedAtMs,
          subagentCount: match.agentCount,
          ageDays: (Date.now() - match.lastModifiedAtMs) / 86_400_000,
          hostId: binding.hostId,
        });
      } else {
        const match = ocListings
          .get(binding.hostId)
          ?.find((session) => session.sessionUuid === binding.sessionId);
        if (match === undefined) continue;
        sessions.push({
          provider: "opencode",
          dir: match.dir,
          sessionUuid: match.sessionUuid,
          sessionFile: match.sessionFile,
          threadId: thread.id,
          title: thread.title ?? null,
          lastModifiedAt: match.lastModifiedAtMs,
          subagentCount: match.agentCount,
          ageDays: (Date.now() - match.lastModifiedAtMs) / 86_400_000,
          hostId: binding.hostId,
        });
      }
    }
    sessions.sort((a, b) => (b.lastModifiedAt ?? 0) - (a.lastModifiedAt ?? 0));
    return { sessions: sessions.slice(0, 40), total: sessions.length };
  }

  bb.rpc.register(rpcContract, {
    agents_list: ({ threadId }) => agentsList(threadId),
    agent_transcript: ({ threadId, agentId }) => agentTranscript(threadId, agentId),
    agent_output: ({ threadId, agentId }) => agentOutput(threadId, agentId),
    agent_patch: ({ threadId, agentId }) => agentPatch(threadId, agentId),
    agent_inject: ({ threadId, text, agentId }) => agentInject(threadId, text, agentId),
    sessions_list: ({ projectId, provider }) => sessionsList(projectId, provider ?? null),

    hostStatus: async ({ threadId }) => {
      const binding = threadId === null ? null : await resolveBinding(threadId);
      if (binding === null) {
        return { provider: null, sessionsRoot: null, dbPath: null, exists: false, error: null };
      }
      try {
        if (binding.provider === "omp") {
          const info = await host.call("omp_hostInfo", null, { hostId: binding.hostId, timeoutMs: 10000 });
          return { provider: "omp" as const, sessionsRoot: info.sessionsRoot, dbPath: null, exists: info.exists, error: null };
        }
        const info = await host.call("opencode_hostInfo", null, { hostId: binding.hostId, timeoutMs: 10000 });
        return { provider: "opencode" as const, sessionsRoot: null, dbPath: info.dbPath, exists: info.exists, error: null };
      } catch (cause) {
        return {
          provider: binding.provider,
          sessionsRoot: null,
          dbPath: null,
          exists: false,
          error: cause instanceof Error ? cause.message : String(cause),
        };
      }
    },
  });

  // ---- Agent tools: read-only, mirroring the CLI read paths -------------------

  bb.agents.registerTool({
    name: "omp_subagents_roster",
    description:
      "List the subagents of an OMP thread: status, tool count and task per agent. Read-only. Defaults to the current thread.",
    presentation: { label: { pending: "Reading OMP subagents", completed: "Read OMP subagents" } },
    parameters: z.object({
      threadId: z.string().min(1).optional().describe("BB thread id of an OMP thread; default: this thread"),
    }),
    async execute({ threadId }, ctx) {
      const target = threadId ?? ctx.threadId;
      const result = await agentsList(target);
      if (result.provider !== "omp" || result.sessionUuid === null) {
        throw new Error(`Thread ${target} has no enabled OMP session on its host`);
      }
      return clipReport(rosterText(result.agents), MAX_TOOL_CHARS, "head");
    },
  });

  bb.agents.registerTool({
    name: "omp_subagent_read",
    description:
      "Read one OMP subagent's final output or its transcript (agent ids come from omp_subagents_roster). Read-only. Defaults to the current thread.",
    presentation: { label: { pending: "Reading OMP subagent", completed: "Read OMP subagent" } },
    parameters: z.object({
      agentId: agentIdSchema.describe("Agent id from the roster, e.g. ReviewAuth or Parent.Child"),
      part: z.enum(["output", "transcript"]).default("output").describe("output: final result artifact; transcript: chronological feed, newest last"),
      threadId: z.string().min(1).optional().describe("BB thread id of an OMP thread; default: this thread"),
    }),
    async execute({ agentId, part, threadId }, ctx) {
      const target = threadId ?? ctx.threadId;
      const binding = await resolveBinding(target);
      if (binding?.provider !== "omp") throw new Error(`Thread ${target} has no enabled OMP session on its host`);
      if (part === "transcript") {
        const { entries, truncated } = await agentTranscript(target, agentId);
        const note = truncated ? "[older transcript rows omitted]\n" : "";
        return clipReport(`${note}${transcriptText(entries)}`, MAX_TOOL_CHARS, "tail");
      }
      const result = await agentOutput(target, agentId);
      const note = result.truncated ? "\n[output truncated at the source]" : "";
      return clipReport(`${result.content}${note}`, MAX_TOOL_CHARS, "head");
    },
  });

  bb.agents.registerTool({
    name: "opencode_subagents_roster",
    description:
      "List the subagents of an OpenCode thread: status, tool count and task per agent. Read-only. Defaults to the current thread.",
    presentation: { label: { pending: "Reading OpenCode subagents", completed: "Read OpenCode subagents" } },
    parameters: z.object({
      threadId: z.string().min(1).optional().describe("BB thread id of an OpenCode thread; default: this thread"),
    }),
    async execute({ threadId }, ctx) {
      const target = threadId ?? ctx.threadId;
      const result = await agentsList(target);
      if (result.provider !== "opencode" || result.sessionUuid === null) {
        throw new Error(`Thread ${target} has no enabled OpenCode session on its host`);
      }
      return clipReport(rosterText(result.agents), MAX_TOOL_CHARS, "head");
    },
  });

  bb.agents.registerTool({
    name: "opencode_subagent_read",
    description:
      "Read one OpenCode subagent's final output or its transcript (agent ids come from opencode_subagents_roster). Read-only. Defaults to the current thread.",
    presentation: { label: { pending: "Reading OpenCode subagent", completed: "Read OpenCode subagent" } },
    parameters: z.object({
      agentId: agentIdSchema.describe("Agent session id from the roster, e.g. ses_d695512b8ffe1RY1nQ8m621cxy"),
      part: z.enum(["output", "transcript"]).default("output").describe("output: final assistant text; transcript: chronological feed, newest last"),
      threadId: z.string().min(1).optional().describe("BB thread id of an OpenCode thread; default: this thread"),
    }),
    async execute({ agentId, part, threadId }, ctx) {
      const target = threadId ?? ctx.threadId;
      const binding = await resolveBinding(target);
      if (binding?.provider !== "opencode") throw new Error(`Thread ${target} has no enabled OpenCode session on its host`);
      if (part === "transcript") {
        const { entries, truncated } = await agentTranscript(target, agentId);
        const note = truncated ? "[older transcript rows omitted]\n" : "";
        return clipReport(`${note}${transcriptText(entries)}`, MAX_TOOL_CHARS, "tail");
      }
      const result = await agentOutput(target, agentId);
      const note = result.truncated ? "\n[output truncated at the source]" : "";
      return clipReport(`${result.content}${note}`, MAX_TOOL_CHARS, "head");
    },
  });

  // ---- CLI ------------------------------------------------------------------------

  const usage = [
    "Usage:",
    "  bb subagents-watcher list [--json] [--provider omp|opencode]   Sessions on every machine, with subagent counts",
    "  bb subagents-watcher agents <thread-id> [--json]               Roster for one OMP/OpenCode thread",
    "  bb subagents-watcher transcript <thread-id> <agent> [--json]",
    "  bb subagents-watcher output <thread-id> <agent> [--json]       Final output artifact / assistant text",
    "  bb subagents-watcher inject [--json] [--agent <id>] <thread-id> <message>",
    "                                                                 Send a message into the thread; with --agent the",
    "                                                                 main agent forwards it to that live subagent.",
    "                                                                 Everything after <thread-id> is the message.",
    "Settings: bb plugin config subagents-watcher set ompEnabled false|true",
    "          bb plugin config subagents-watcher set opencodeEnabled false|true",
  ].join("\n");

  async function listingHosts(): Promise<string[]> {
    const ids = new Set<string>();
    const primary = await bb.sdk.system.config();
    const primaryId = (primary as { primaryHostId?: string | null }).primaryHostId ?? "";
    if (primaryId !== "") ids.add(primaryId);
    for (const known of await bb.sdk.hosts.list()) {
      if (known.status === "connected" && known.lifecycle.phase === "active") ids.add(known.id);
    }
    for (const binding of bindings.values()) ids.add(binding.hostId);
    return [...ids];
  }

  bb.cli.register({
    name: "subagents-watcher",
    summary: "Inspect and steer the subagents of OMP and OpenCode threads",
    commands: [
      { name: "list", summary: "List OMP and OpenCode sessions on every machine", usage: "bb subagents-watcher list [--json] [--provider omp|opencode]" },
      { name: "agents", summary: "Subagent roster for a thread", usage: "bb subagents-watcher agents <thread-id> [--json]" },
      { name: "transcript", summary: "One subagent's transcript", usage: "bb subagents-watcher transcript <thread-id> <agent> [--json]" },
      { name: "output", summary: "One subagent's final output", usage: "bb subagents-watcher output <thread-id> <agent> [--json]" },
      { name: "inject", summary: "Send a message into a thread, or to one of its live subagents", usage: "bb subagents-watcher inject [--json] [--agent <id>] <thread-id> <message>" },
    ],
    async run(argv) {
      const args = [...argv];
      let json = false;
      while (args[0] === "--json") {
        json = true;
        args.shift();
      }
      const command = args.shift();
      const usageError = (message?: string) => ({
        exitCode: 1,
        stderr: message === undefined ? usage : `${message}\n${usage}`,
      });
      const reply = (value: unknown, text: string) => ({
        exitCode: 0,
        stdout: json ? JSON.stringify(value, null, 2) : text,
      });
      if (command !== "inject" && args.includes("--json")) {
        json = true;
        for (let at = args.indexOf("--json"); at !== -1; at = args.indexOf("--json")) {
          args.splice(at, 1);
        }
      }
      switch (command) {
        case undefined:
        case "help":
        case "--help":
          return { exitCode: 0, stdout: usage };
        case "list": {
          let providerFilter: SubagentProvider | null = null;
          const providerAt = args.indexOf("--provider");
          if (providerAt !== -1) {
            const value = args[providerAt + 1];
            const parsed = providerSchema.safeParse(value);
            if (!parsed.success) return usageError("--provider must be omp or opencode.");
            providerFilter = parsed.data;
            args.splice(providerAt, 2);
          }
          const wantOmp = providerFilter === null || providerFilter === "omp";
          const wantOpenCode = providerFilter === null || providerFilter === "opencode";
          const hostIds = await listingHosts();
          if (hostIds.length === 0) return { exitCode: 1, stderr: "No enrolled host." };
          type ListedSession = {
            provider: SubagentProvider;
            dir: string;
            sessionUuid: string;
            sessionFile: string;
            artifactsDir?: string;
            lastModifiedAtMs: number;
            agentCount: number;
            hostId?: string;
          };
          const settled = await Promise.allSettled(
            hostIds.map(async (hostId) => {
              const sessions: ListedSession[] = [];
              if (wantOmp && ompEnabled) {
                try {
                  const list = await host.call("omp_sessions_list", { limit: 40 }, { hostId, timeoutMs: 30000 });
                  for (const session of list.sessions) sessions.push({ provider: "omp", ...session });
                } catch (cause) {
                  if (!wantOpenCode || !opencodeEnabled) throw cause;
                }
              }
              if (wantOpenCode && opencodeEnabled) {
                try {
                  const list = await host.call("opencode_sessions_list", { limit: 40 }, { hostId, timeoutMs: 30000 });
                  for (const session of list.sessions) sessions.push({ provider: "opencode", ...session });
                } catch (cause) {
                  if (!wantOmp || !ompEnabled) throw cause;
                }
              }
              return { hostId, sessions };
            }),
          );
          const merged: ListedSession[] = settled
            .flatMap((result) => (result.status === "fulfilled" ? [result.value] : []))
            .flatMap(({ hostId, sessions }) => sessions.map((session) => ({ ...session, hostId })))
            .sort((a, b) => b.lastModifiedAtMs - a.lastModifiedAtMs)
            .slice(0, 40);
          const failures = settled.flatMap((result, index) =>
            result.status === "rejected"
              ? [`${hostIds[index]}: ${result.reason instanceof Error ? result.reason.message : String(result.reason)}`]
              : [],
          );
          if (merged.length === 0 && failures.length === hostIds.length) {
            return { exitCode: 1, stderr: `Could not list sessions:\n${failures.join("\n")}` };
          }
          const lines = merged.map(
            (session) =>
              `${session.agentCount} agents  [${session.provider}]  ${new Date(session.lastModifiedAtMs).toISOString()}  ${session.dir}/${session.sessionUuid}` +
              (hostIds.length > 1 ? `  [${session.hostId}]` : ""),
          );
          const result = reply(merged, lines.length === 0 ? "No subagent sessions." : lines.join("\n"));
          return failures.length === 0
            ? result
            : { ...result, stderr: `Skipped machines:\n${failures.join("\n")}` };
        }
        case "agents": {
          const threadId = args[0];
          if (threadId === undefined) break;
          const { provider, agents } = await agentsList(threadId);
          if (provider === null) return { exitCode: 1, stderr: `Thread ${threadId} is not an enabled OMP or OpenCode session` };
          return reply(agents, rosterText(agents));
        }
        case "transcript": {
          const [threadId, agentId] = args;
          if (threadId === undefined || agentId === undefined) break;
          const { entries } = await agentTranscript(threadId, agentId);
          return reply(entries, transcriptText(entries));
        }
        case "output": {
          const [threadId, agentId] = args;
          if (threadId === undefined || agentId === undefined) break;
          const result = await agentOutput(threadId, agentId);
          return reply(result, result.content);
        }
        case "inject": {
          let agentId: string | null = null;
          while (args[0]?.startsWith("--")) {
            const option = args.shift();
            if (option === "--json") json = true;
            else if (option === "--agent") {
              const value = args.shift();
              const parsed = agentIdSchema.safeParse(value);
              if (!parsed.success) return usageError("--agent needs a valid agent id.");
              agentId = parsed.data;
            } else return usageError(`Unknown option ${option}.`);
          }
          const threadId = args.shift();
          const text = args.join(" ").trim();
          if (threadId === undefined || text === "") break;
          const result = await agentInject(threadId, text, agentId);
          return reply(
            result,
            `Message ${result.delivery} to ${agentId === null ? threadId : `${agentId} via ${threadId}`}`,
          );
        }
      }
      return usageError();
    },
  });

  bb.onDispose(() => {
    bindings.clear();
    bb.log.info("disposed");
  });
}
