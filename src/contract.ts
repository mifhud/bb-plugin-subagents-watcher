// bb-plugin-subagents-watcher — shared schemas, the bb.host RPC contract, and
// the host signal set. One schema source feeds the host contract, the server RPC
// (frontend), and the frontend's type-only import.
import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

export const providerSchema = z.enum(["omp", "opencode"]);
export type SubagentProvider = z.infer<typeof providerSchema>;

// ---- Shared shapes --------------------------------------------------------

export const agentStatusSchema = z.enum([
  "running",
  "finished",
  "interrupted",
  "failed",
  "partial",
]);

export const agentIndicatorSchema = z.enum([
  "runtime",
  "unread-success",
  "unread-error",
  "waiting-for-input",
  "none",
]);

export const agentSummarySchema = z.object({
  id: z.string(),
  /** OpenCode parent session id; null for OMP agents (lineage is in the dot id). */
  parentId: z.string().nullable(),
  agent: z.string().nullable(),
  modelRole: z.string().nullable(),
  resolvedModel: z.string().nullable(),
  readOnly: z.boolean().nullable(),
  status: agentStatusSchema,
  task: z.string(),
  createdAtMs: z.number().nullable(),
  endedAtMs: z.number().nullable(),
  lastActivityAtMs: z.number().nullable(),
  currentTool: z.string().nullable(),
  currentToolIntent: z.string().nullable(),
  toolCount: z.number().int().min(0),
  requestCount: z.number().int().min(0),
  tokensIn: z.number().nullable(),
  tokensOut: z.number().nullable(),
  contextTokens: z.number().nullable(),
  costTotal: z.number().nullable(),
  hasMd: z.boolean(),
  hasJson: z.boolean(),
  hasPatch: z.boolean(),
  nested: z.array(z.string()),
  activeSeconds: z.number().nullable(),
  indicator: agentIndicatorSchema,
  error: z.string().nullable(),
  spawnedInLatestBatch: z.boolean(),
});

export const transcriptEntrySchema = z.object({
  t: z.number(),
  role: z.enum(["user", "assistant", "toolCall", "toolResult", "notice", "irc"]),
  summary: z.string(),
  text: z.string().nullable(),
  toolName: z.string().nullable(),
  intent: z.string().nullable(),
  tokensIn: z.number().nullable(),
  tokensOut: z.number().nullable(),
  costTotal: z.number().nullable(),
  model: z.string().nullable(),
});

export const sessionSummarySchema = z.object({
  provider: providerSchema,
  dir: z.string(),
  sessionUuid: z.string(),
  sessionFile: z.string(),
  threadId: z.string().nullable(),
  title: z.string().nullable(),
  lastModifiedAt: z.number().nullable(),
  subagentCount: z.number().int().min(0),
  ageDays: z.number(),
  hostId: z.string(),
});

export type AgentStatus = z.infer<typeof agentStatusSchema>;
export type AgentIndicator = z.infer<typeof agentIndicatorSchema>;
export type AgentSummary = z.infer<typeof agentSummarySchema>;
export type TranscriptEntry = z.infer<typeof transcriptEntrySchema>;
export type SessionSummary = z.infer<typeof sessionSummarySchema>;

// ---- bb.host contract ------------------------------------------------------
//
// The host owns every read on the machine that holds the data:
//   * OMP: `~/.omp/agent/sessions` files, resolved from an artifacts dir.
//   * OpenCode: `~/.local/share/opencode/opencode.db`, resolved from a session id.

export const agentIdSchema = z
  .string()
  .min(1)
  .max(200)
  .regex(
    /^[A-Za-z0-9][A-Za-z0-9._-]*$/,
    "agentId must be a flat file basename or OpenCode session id",
  );

export const sessionIdSchema = agentIdSchema;

const ompArtifactsDir = z.string().min(1);
const opencodeSessionId = sessionIdSchema;
const transcripts = z.object({
  entries: z.array(transcriptEntrySchema),
  truncated: z.boolean(),
});

export const hostContract = defineRpcContract({
  // ---- OMP ----
  omp_hostInfo: {
    input: z.null(),
    output: z.object({ sessionsRoot: z.string(), exists: z.boolean() }),
  },
  omp_sessions_list: {
    input: z.object({ limit: z.number().int().min(1).max(200) }),
    output: z.object({
      sessions: z.array(
        z.object({
          dir: z.string(),
          sessionUuid: z.string(),
          sessionFile: z.string(),
          artifactsDir: z.string(),
          lastModifiedAtMs: z.number(),
          agentCount: z.number().int().min(0),
        }),
      ),
    }),
  },
  omp_session_find: {
    input: z.object({ uuid: z.string().regex(/^[0-9a-f-]{36}$/) }),
    output: z.object({ artifactsDir: z.string().nullable() }),
  },
  omp_agents_list: {
    input: z.object({ artifactsDir: ompArtifactsDir }),
    output: z.object({ agents: z.array(agentSummarySchema) }),
  },
  omp_agent_transcript: {
    input: z.object({ artifactsDir: ompArtifactsDir, agentId: agentIdSchema }),
    output: transcripts,
  },
  omp_agent_output: {
    input: z.object({ artifactsDir: ompArtifactsDir, agentId: agentIdSchema }),
    output: z.object({ kind: z.enum(["md", "json"]), content: z.string(), truncated: z.boolean() }),
  },
  omp_agent_patch: {
    input: z.object({ artifactsDir: ompArtifactsDir, agentId: agentIdSchema }),
    output: z.object({ content: z.string(), truncated: z.boolean() }),
  },

  // ---- OpenCode ----
  opencode_hostInfo: {
    input: z.null(),
    output: z.object({ dbPath: z.string(), exists: z.boolean() }),
  },
  opencode_sessions_list: {
    input: z.object({ limit: z.number().int().min(1).max(200) }),
    output: z.object({
      sessions: z.array(
        z.object({
          dir: z.string(),
          sessionUuid: z.string(),
          sessionFile: z.string(),
          lastModifiedAtMs: z.number(),
          agentCount: z.number().int().min(0),
        }),
      ),
    }),
  },
  opencode_agents_list: {
    input: z.object({ sessionId: opencodeSessionId }),
    output: z.object({ agents: z.array(agentSummarySchema) }),
  },
  opencode_agent_transcript: {
    input: z.object({ sessionId: opencodeSessionId, agentId: agentIdSchema }),
    output: transcripts,
  },
  opencode_agent_output: {
    input: z.object({ sessionId: opencodeSessionId, agentId: agentIdSchema }),
    output: z.object({ kind: z.enum(["md", "json"]), content: z.string(), truncated: z.boolean() }),
  },
});

export type HostSessionsListResult = z.infer<
  (typeof hostContract)["omp_sessions_list"]["output"]
>;
export type OpenCodeHostSessionsListResult = z.infer<
  (typeof hostContract)["opencode_sessions_list"]["output"]
>;

// Host → server signals.
export const hostSignals = {
  omp_changed: {
    payload: z.object({
      sessionUuid: z.string(),
      paths: z.array(z.string()),
    }),
  },
  opencode_changed: {
    payload: z.object({
      dbPath: z.string(),
      paths: z.array(z.string()),
    }),
  },
} as const;
