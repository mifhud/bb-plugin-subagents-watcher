// bb-plugin-subagents-watcher — pure parsing helpers for OpenCode's SQLite
// session data (schema v2).
//
// OpenCode stores every subagent in the same `session_v2` table as its parent
// (`parent_id` points at the parent session) and keeps messages in
// `session_message.data` as JSON. Nothing here touches the database or the
// clock directly; host.ts reads rows and calls these functions.
import type {
  AgentStatus,
  AgentSummary,
  TranscriptEntry,
} from "./contract.ts";

export type SessionRow = {
  id: string;
  parent_id: string | null;
  title: string | null;
  directory: string;
  agent: string | null;
  model: string | null;
  cost: number;
  tokens_input: number;
  tokens_output: number;
  tokens_reasoning: number;
  tokens_cache_read: number;
  tokens_cache_write: number;
  time_created: number;
  time_updated: number;
  time_busy: number | null;
  time_idle: number | null;
  idle_outcome: string | null;
};

export type MessageRow = {
  id: string;
  seq: number;
  type: string;
  data: string;
  time_created: number;
};

type Json = Record<string, unknown>;

type ToolPart = {
  name: string;
  input: Json;
  status: string | null;
  contentText: string;
  error: string | null;
  time: { created?: number; ran?: number; completed?: number };
};

/** A running session that has not written anything for this long is an orphan. */
export const STALE_RUNNING_MS = 90_000;

const asRecord = (value: unknown): Json | null =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Json)
    : null;

const asString = (value: unknown): string | null =>
  typeof value === "string" && value.length > 0 ? value : null;

const asNumber = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) ? value : null;

function parseJson(text: string): Json | null {
  try {
    return asRecord(JSON.parse(text));
  } catch {
    return null;
  }
}

export function parseModel(raw: string | null): { label: string | null } {
  if (raw === null || raw === "") return { label: null };
  const data = parseJson(raw);
  if (data === null) return { label: raw };
  const provider = asString(data.providerID);
  const id = asString(data.id) ?? asString(data.modelID);
  if (id === null) return { label: null };
  return { label: provider === null ? id : `${provider}/${id}` };
}

function messageData(message: MessageRow): Json | null {
  return parseJson(message.data);
}

function messageTime(message: MessageRow, data: Json | null): number {
  const time = asRecord(data?.time);
  return asNumber(time?.created) ?? message.time_created;
}

function preview(text: string, max = 160): string {
  const oneLine = text.replace(/\s+/g, " ").trim();
  return oneLine.length <= max ? oneLine : `${oneLine.slice(0, max - 1)}…`;
}

/** A short human description of a tool's input. */
export function intentOf(name: string, input: Json): string {
  const pick = (...keys: string[]): string | null => {
    for (const key of keys) {
      const value = input[key];
      if (typeof value === "string" && value.trim() !== "") return preview(value, 160);
    }
    return null;
  };
  const lower = name.toLowerCase();
  if (lower === "subagent" || lower === "task") {
    const agent = asString(input.agent);
    const description = asString(input.description);
    if (agent !== null && description !== null) return `${agent}: ${preview(description, 120)}`;
    if (description !== null) return preview(description, 160);
  }
  if (lower === "shell" || lower === "bash") {
    const command = pick("command", "cmd");
    if (command !== null) return command;
  }
  const byName = pick(
    "description",
    "command",
    "filePath",
    "path",
    "pattern",
    "query",
    "url",
    "id",
  );
  if (byName !== null) return byName;
  for (const value of Object.values(input)) {
    if (typeof value === "string" && value.trim() !== "") return preview(value, 120);
  }
  return "";
}

function toolParts(data: Json | null): ToolPart[] {
  const content = Array.isArray(data?.content) ? data.content : [];
  const out: ToolPart[] = [];
  for (const item of content) {
    const part = asRecord(item);
    if (part === null || part.type !== "tool") continue;
    const name = asString(part.name) ?? "tool";
    const state = asRecord(part.state) ?? {};
    const input = asRecord(state.input) ?? {};
    const contentParts = Array.isArray(state.content) ? state.content : [];
    const contentText = contentParts
      .map((entry) => asString(asRecord(entry)?.text) ?? "")
      .filter((text) => text !== "")
      .join("\n");
    const error =
      asString(state.error) ??
      asString(asRecord(state.metadata)?.error) ??
      (state.status === "failed" || state.status === "error" ? asString(part.error) : null);
    const time = asRecord(part.time) ?? {};
    out.push({
      name,
      input,
      status: asString(state.status),
      contentText,
      error,
      time: {
        ...(asNumber(time.created) === null ? {} : { created: asNumber(time.created)! }),
        ...(asNumber(time.ran) === null ? {} : { ran: asNumber(time.ran)! }),
        ...(asNumber(time.completed) === null ? {} : { completed: asNumber(time.completed)! }),
      },
    });
  }
  return out;
}

function assistantTexts(data: Json | null): string[] {
  const content = Array.isArray(data?.content) ? data.content : [];
  const texts: string[] = [];
  for (const item of content) {
    const part = asRecord(item);
    if (part === null || part.type !== "text") continue;
    const text = asString(part.text);
    if (text !== null && text.trim() !== "") texts.push(text);
  }
  return texts;
}

function assistantText(data: Json | null): string {
  return assistantTexts(data).join("\n\n").trim();
}

function isToolOpen(part: ToolPart): boolean {
  if (part.status !== null) {
    return part.status !== "completed" && part.status !== "error" && part.status !== "failed";
  }
  return part.time.completed === undefined;
}

/** The newest assistant message carrying a final text answer. */
export function finalOutput(messages: readonly MessageRow[]): string {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]!;
    if (message.type !== "assistant") continue;
    const text = assistantText(messageData(message));
    if (text !== "") return text;
  }
  return "";
}

function firstUserText(messages: readonly MessageRow[]): string {
  for (const message of messages) {
    if (message.type !== "user") continue;
    const data = messageData(message);
    const text = asString(data?.text);
    if (text === null) continue;
    const cleaned = text.replace(/^You are a subagent spawned by another session\.\s*/i, "").trim();
    if (cleaned !== "") return preview(cleaned, 200);
  }
  return "";
}

function lastActivityMs(row: SessionRow, messages: readonly MessageRow[]): number {
  let latest = row.time_updated ?? row.time_created;
  for (const message of messages) {
    const data = messageData(message);
    const time = asRecord(data?.time);
    const candidate = Math.max(
      messageTime(message, data),
      asNumber(time?.streamed) ?? 0,
      asNumber(time?.completed) ?? 0,
    );
    if (candidate > latest) latest = candidate;
  }
  return latest;
}

function outcomeStatus(outcome: string | null): AgentStatus | null {
  if (outcome === "failed") return "failed";
  if (outcome === "interrupted" || outcome === "cancelled" || outcome === "canceled") return "interrupted";
  if (outcome === "succeeded" || outcome === "completed") return "finished";
  return null;
}

/** Derive the status from the session row, its idle message, and its freshness. */
export function deriveStatus(
  row: SessionRow,
  messages: readonly MessageRow[],
  now: number,
): AgentStatus {
  const last = messages[messages.length - 1];
  if (last !== undefined && last.type === "idle") {
    const data = messageData(last);
    const status = outcomeStatus(asString(data?.outcome) ?? row.idle_outcome);
    if (status !== null) return status;
  }
  if (row.time_idle !== null && (row.time_busy === null || row.time_idle >= row.time_busy)) {
    return outcomeStatus(row.idle_outcome) ?? "finished";
  }
  const busy = row.time_busy !== null;
  const idleAfterBusy = row.time_idle !== null && row.time_busy !== null && row.time_idle >= row.time_busy;
  if (busy && !idleAfterBusy) {
    return now - lastActivityMs(row, messages) > STALE_RUNNING_MS ? "partial" : "running";
  }
  // Older migrated sessions have no busy/idle timestamps: fall back to the
  // last assistant message's completion time.
  const lastAssistant = [...messages].reverse().find((message) => message.type === "assistant");
  if (lastAssistant !== undefined) {
    const data = messageData(lastAssistant);
    const time = asRecord(data?.time);
    if (asNumber(time?.completed) !== null) return "finished";
    if (data?.finish === "error") return "failed";
    return now - lastActivityMs(row, messages) > STALE_RUNNING_MS ? "partial" : "running";
  }
  if (row.idle_outcome !== null) return outcomeStatus(row.idle_outcome) ?? "finished";
  return messages.length === 0 ? "finished" : "partial";
}

function openTool(messages: readonly MessageRow[]): { name: string; intent: string } | null {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]!;
    if (message.type !== "assistant") continue;
    const parts = toolParts(messageData(message));
    for (let partIndex = parts.length - 1; partIndex >= 0; partIndex -= 1) {
      const part = parts[partIndex]!;
      if (isToolOpen(part)) {
        return { name: part.name, intent: intentOf(part.name, part.input) };
      }
    }
  }
  return null;
}

function countTools(messages: readonly MessageRow[]): number {
  let count = 0;
  for (const message of messages) {
    if (message.type === "assistant") count += toolParts(messageData(message)).length;
  }
  return count;
}

function lastError(messages: readonly MessageRow[]): string | null {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]!;
    if (message.type !== "assistant") continue;
    const data = messageData(message);
    const parts = toolParts(data);
    for (let partIndex = parts.length - 1; partIndex >= 0; partIndex -= 1) {
      const part = parts[partIndex]!;
      if (part.error !== null) return part.error;
    }
    if (data?.finish === "error") {
      const error = asString(data.error);
      if (error !== null) return error;
    }
  }
  return null;
}

function assistantCount(messages: readonly MessageRow[]): number {
  return messages.filter((message) => message.type === "assistant").length;
}

function lastAssistantModel(messages: readonly MessageRow[]): string | null {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]!;
    if (message.type !== "assistant") continue;
    const data = messageData(message);
    const model = asRecord(data?.model);
    if (model === null) continue;
    const provider = asString(model.providerID);
    const id = asString(model.id) ?? asString(model.modelID);
    if (id !== null) return provider === null ? id : `${provider}/${id}`;
  }
  return null;
}

function lastAssistantAgent(messages: readonly MessageRow[]): string | null {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]!;
    if (message.type !== "assistant") continue;
    const agent = asString(messageData(message)?.agent);
    if (agent !== null) return agent;
  }
  return null;
}

function contextTokens(messages: readonly MessageRow[]): number | null {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]!;
    if (message.type !== "assistant") continue;
    const tokens = asRecord(messageData(message)?.tokens);
    if (tokens === null) continue;
    const input = asNumber(tokens.input) ?? 0;
    const cache = asRecord(tokens.cache);
    const read = asNumber(cache?.read) ?? 0;
    const write = asNumber(cache?.write) ?? 0;
    return input + read + write;
  }
  return null;
}

/**
 * Ids spawned by the newest assistant message that called `subagent`/`task`,
 * taken from tool metadata or from the background-result text.
 */
export function latestBatchChildren(messages: readonly MessageRow[]): Set<string> {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]!;
    if (message.type !== "assistant") continue;
    const data = messageData(message);
    const content = Array.isArray(data?.content) ? data.content : [];
    const ids = new Set<string>();
    for (const item of content) {
      const part = asRecord(item);
      if (part === null || part.type !== "tool") continue;
      const name = asString(part.name);
      if (name !== "subagent" && name !== "task") continue;
      const state = asRecord(part.state) ?? {};
      const metadata = asRecord(state.metadata);
      const sessionID = asString(metadata?.sessionID) ?? asString(metadata?.sessionId);
      if (sessionID !== null) ids.add(sessionID);
      const contentParts = Array.isArray(state.content) ? state.content : [];
      for (const entry of contentParts) {
        const text = asString(asRecord(entry)?.text) ?? "";
        for (const match of text.matchAll(/sessionID:\s*(ses_[A-Za-z0-9]+)/g)) {
          if (match[1] !== undefined) ids.add(match[1]);
        }
      }
    }
    if (ids.size > 0) return ids;
  }
  return new Set();
}

export function summarizeAgent(
  row: SessionRow,
  messages: readonly MessageRow[],
  now: number,
  options: { spawnedInLatestBatch: boolean; nested: string[] },
): AgentSummary {
  const status = deriveStatus(row, messages, now);
  const last = messages[messages.length - 1];
  const idleData = last?.type === "idle" ? messageData(last) : null;
  const idleAt = asNumber(asRecord(idleData?.time)?.created) ?? row.time_idle;
  const tool = status === "running" ? openTool(messages) : null;
  const output = finalOutput(messages);
  const settled = status !== "running" && status !== "partial";
  const start = row.time_busy ?? row.time_created;
  const end = settled ? (idleAt ?? row.time_updated) : now;
  const model = parseModel(row.model).label ?? lastAssistantModel(messages);
  const tokensIn = row.tokens_input + row.tokens_cache_read + row.tokens_cache_write;
  const tokensOut = row.tokens_output + row.tokens_reasoning;
  return {
    id: row.id,
    parentId: row.parent_id,
    agent: row.agent ?? lastAssistantAgent(messages),
    modelRole: null,
    resolvedModel: model,
    readOnly: null,
    status,
    task: row.title?.trim() || firstUserText(messages) || row.id,
    createdAtMs: row.time_created,
    endedAtMs: settled ? idleAt : null,
    lastActivityAtMs: lastActivityMs(row, messages),
    currentTool: tool?.name ?? null,
    currentToolIntent: tool?.intent ?? null,
    toolCount: countTools(messages),
    requestCount: assistantCount(messages),
    tokensIn,
    tokensOut,
    contextTokens: contextTokens(messages),
    costTotal: row.cost,
    hasMd: output !== "",
    hasJson: false,
    hasPatch: false,
    nested: options.nested,
    activeSeconds:
      typeof start === "number" && typeof end === "number" && end >= start
        ? Math.round((end - start) / 1000)
        : null,
    indicator: status === "running" ? "runtime" : status === "failed" ? "unread-error" : "none",
    error: status === "failed" ? (lastError(messages) ?? "Session failed") : null,
    spawnedInLatestBatch: options.spawnedInLatestBatch,
  };
}

/** Parse a session's messages into the shared transcript feed, newest last. */
export function parseTranscript(
  messages: readonly MessageRow[],
  maxEntries = 500,
): { entries: TranscriptEntry[]; truncated: boolean } {
  const entries: TranscriptEntry[] = [];
  for (const message of messages) {
    const data = messageData(message);
    const t = messageTime(message, data);
    if (message.type === "user") {
      const text = asString(data?.text) ?? "";
      entries.push({
        t,
        role: "user",
        summary: preview(text),
        text,
        toolName: null,
        intent: null,
        tokensIn: null,
        tokensOut: null,
        costTotal: null,
        model: null,
      });
      continue;
    }
    if (message.type === "assistant") {
      const tokens = asRecord(data?.tokens);
      const cache = asRecord(tokens?.cache);
      const tokensIn =
        tokens === null
          ? null
          : (asNumber(tokens.input) ?? 0) + (asNumber(cache?.read) ?? 0) + (asNumber(cache?.write) ?? 0);
      const tokensOut =
        tokens === null ? null : (asNumber(tokens.output) ?? 0) + (asNumber(tokens.reasoning) ?? 0);
      const model = asRecord(data?.model);
      const modelLabel =
        model === null
          ? null
          : (() => {
              const provider = asString(model.providerID);
              const id = asString(model.id) ?? asString(model.modelID);
              if (id === null) return null;
              return provider === null ? id : `${provider}/${id}`;
            })();
      const cost = asNumber(data?.cost);
      for (const text of assistantTexts(data)) {
        entries.push({
          t,
          role: "assistant",
          summary: preview(text),
          text,
          toolName: null,
          intent: null,
          tokensIn,
          tokensOut,
          costTotal: cost,
          model: modelLabel,
        });
      }
      for (const part of toolParts(data)) {
        const intent = intentOf(part.name, part.input);
        entries.push({
          t: part.time.created ?? t,
          role: "toolCall",
          summary: intent,
          text: null,
          toolName: part.name,
          intent,
          tokensIn: null,
          tokensOut: null,
          costTotal: null,
          model: modelLabel,
        });
        const resultText = part.error ?? (part.contentText !== "" ? part.contentText : null);
        if (resultText !== null) {
          entries.push({
            t: part.time.completed ?? part.time.ran ?? part.time.created ?? t,
            role: "toolResult",
            summary: preview(resultText),
            text: resultText.length > 4000 ? `${resultText.slice(0, 4000)}…` : resultText,
            toolName: part.name,
            intent: null,
            tokensIn: null,
            tokensOut: null,
            costTotal: null,
            model: null,
          });
        }
      }
      continue;
    }
    if (message.type === "synthetic" || message.type === "system") {
      const text = asString(data?.text) ?? "";
      if (text !== "") {
        entries.push({
          t,
          role: "notice",
          summary: preview(text, 200),
          text: null,
          toolName: null,
          intent: null,
          tokensIn: null,
          tokensOut: null,
          costTotal: null,
          model: null,
        });
      }
    }
  }
  const truncated = entries.length > maxEntries;
  return { entries: truncated ? entries.slice(-maxEntries) : entries, truncated };
}

/** Clip a long output text without splitting a surrogate pair. */
export function clipOutput(
  text: string,
  max = 200_000,
): { content: string; truncated: boolean } {
  if (text.length <= max) return { content: text, truncated: false };
  let end = max;
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return { content: text.slice(0, end), truncated: true };
}
