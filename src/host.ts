// bb-plugin-subagents-watcher — the bb.host entry.
//
// Runs inside the host daemon on each enrolled machine. It owns every read of
// the OMP session tree (`~/.omp/agent/sessions`) and OpenCode's SQLite database
// (`~/.local/share/opencode/opencode.db`), and emits change signals whenever a
// watched session directory or database changes, so live rosters update in BB
// without polling loops.
import { readdir, realpath, stat } from "node:fs/promises";
import { existsSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, sep, type PlatformPath } from "node:path";
import { homedir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import {
  experimental_defineHostEntry,
  type ExperimentalHostRpcContext,
} from "@get-bb/plugin-sdk/host";
import {
  clipOutput as clipOmpOutput,
  finalizeAgent,
  parseAgentRows,
  parseLatestTaskAgents,
  parseTranscript as parseOmpTranscript,
} from "./omp.ts";
import type { ParsedAgent } from "./omp.ts";
import { readHead, readLines, regularFileSize, regularFileStat } from "./bounded-read.ts";
import {
  clipOutput as clipOpenCodeOutput,
  finalOutput as opencodeFinalOutput,
  latestBatchChildren,
  parseTranscript as parseOpenCodeTranscript,
  summarizeAgent as summarizeOpenCodeAgent,
  type MessageRow,
  type SessionRow,
} from "./opencode.ts";
import { hostContract, hostSignals } from "./contract.ts";
import type { AgentSummary } from "./contract.ts";

// ============================================================================
// OMP filesystem reads
// ============================================================================

const MAX_SESSION_SCAN = 200;

/** Agent ids are file basenames: flat name, no separators, no dotfiles. */
const AGENT_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/;

class UnsafePathError extends Error {}

export type PathFlavor = Pick<PlatformPath, "basename" | "isAbsolute" | "relative" | "sep">;

const NATIVE_PATH: PathFlavor = { basename, isAbsolute, relative, sep };

export function isSessionDirUnder(root: string, dir: string, p: PathFlavor = NATIVE_PATH): boolean {
  const rel = p.relative(root, dir);
  if (rel === "" || p.isAbsolute(rel)) return false;
  const parts = rel.split(p.sep);
  return parts.length === 2 && !parts.includes("..");
}

async function confinedArtifactsDir(artifactsDir: string): Promise<string> {
  if (!isAbsolute(artifactsDir)) {
    throw new UnsafePathError("artifactsDir must be absolute");
  }
  const root = sessionsRoot();
  let realRoot: string;
  let realDir: string;
  try {
    realRoot = await realpath(root);
    realDir = await realpath(artifactsDir);
  } catch {
    throw new UnsafePathError("artifactsDir is not a session directory");
  }
  if (!isSessionDirUnder(realRoot, realDir)) {
    throw new UnsafePathError("artifactsDir is not a session directory");
  }
  return realDir;
}

function safeAgentId(agentId: string): string {
  if (!AGENT_ID.test(agentId) || agentId.includes("..")) {
    throw new UnsafePathError(`invalid agent id: ${agentId}`);
  }
  return agentId;
}

function sessionsRoot(): string {
  return process.env.OMP_SESSIONS_DIR ?? join(homedir(), ".omp/agent/sessions");
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

type SessionEntry = {
  dir: string;
  sessionUuid: string;
  sessionFile: string;
  artifactsDir: string;
  lastModifiedAtMs: number;
};

async function listSessions(): Promise<SessionEntry[]> {
  const root = sessionsRoot();
  const out: SessionEntry[] = [];
  let workspaces;
  try {
    workspaces = await readdir(root, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const ws of workspaces) {
    if (!ws.isDirectory()) continue;
    const wsPath = join(root, ws.name);
    let entries;
    try {
      entries = await readdir(wsPath, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const sessionFile = join(wsPath, `${entry.name}.jsonl`);
      if (!(await pathExists(sessionFile))) continue;
      const artifactsDir = join(wsPath, entry.name);
      try {
        const st = await stat(sessionFile);
        out.push({
          dir: ws.name,
          sessionUuid: entry.name,
          sessionFile,
          artifactsDir,
          lastModifiedAtMs: st.mtimeMs,
        });
      } catch {
        // raced away; skip
      }
    }
  }
  out.sort((a, b) => b.lastModifiedAtMs - a.lastModifiedAtMs);
  return out.slice(0, MAX_SESSION_SCAN);
}

const AGENT_JSONL = /^[A-Za-z0-9][A-Za-z0-9._-]*\.jsonl$/;
const AGENT_ARTIFACT = /^[A-Za-z0-9][A-Za-z0-9._-]*\.(jsonl|md|json|patch)$/;

export function isAgentArtifact(file: string, p: PathFlavor = NATIVE_PATH): boolean {
  const name = p.basename(file);
  return name !== "__advisor.jsonl" && AGENT_ARTIFACT.test(name);
}

type AgentFileInfo = { file: string; id: string; mtimeMs: number; size: number };

async function listAgentFiles(artifactsDir: string): Promise<AgentFileInfo[]> {
  const out: AgentFileInfo[] = [];
  for (const dir of await agentDirs(artifactsDir)) {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isFile() || !AGENT_JSONL.test(entry.name)) continue;
      if (entry.name === "__advisor.jsonl") continue;
      const file = join(dir, entry.name);
      try {
        const st = await stat(file);
        out.push({
          file,
          id: entry.name.slice(0, -".jsonl".length),
          mtimeMs: st.mtimeMs,
          size: st.size,
        });
      } catch {
        // raced away; skip
      }
    }
  }
  return out;
}

const MAX_CACHED_TRANSCRIPTS = 1000;
const MAX_CACHED_PARENT_BATCHES = 64;

type FileVersion = { mtimeMs: number; size: number };

const transcriptCache = new Map<string, FileVersion & { parsed: ParsedAgent }>();
const parentBatchCache = new Map<string, FileVersion & { batch: Set<string> }>();

function remember<V>(cache: Map<string, V>, key: string, value: V, max: number): void {
  cache.delete(key);
  cache.set(key, value);
  while (cache.size > max) {
    const oldest = cache.keys().next();
    if (oldest.done) break;
    cache.delete(oldest.value);
  }
}

function pruneSessionCache(confined: string, keep: ReadonlySet<string>): void {
  const prefix = `${confined}${sep}`;
  for (const file of transcriptCache.keys()) {
    if (file.startsWith(prefix) && !keep.has(file)) transcriptCache.delete(file);
  }
}

function dropSessionCache(confined: string): void {
  pruneSessionCache(confined, new Set());
  parentBatchCache.delete(`${confined}.jsonl`);
}

async function readAgent(info: AgentFileInfo, now: number): Promise<AgentSummary | null> {
  try {
    let parsed: ParsedAgent;
    const cached = transcriptCache.get(info.file);
    if (cached !== undefined && cached.mtimeMs === info.mtimeMs && cached.size === info.size) {
      parsed = cached.parsed;
      remember(transcriptCache, info.file, cached, MAX_CACHED_TRANSCRIPTS);
    } else {
      parsed = parseAgentRows(info.id, await readLines(info.file, 1_500_000));
      remember(
        transcriptCache,
        info.file,
        { mtimeMs: info.mtimeMs, size: info.size, parsed },
        MAX_CACHED_TRANSCRIPTS,
      );
    }
    const base = info.file.slice(0, -".jsonl".length);
    const [hasMd, hasJson, hasPatch] = await Promise.all([
      pathExists(`${base}.md`),
      pathExists(`${base}.json`),
      pathExists(`${base}.patch`),
    ]);
    return finalizeAgent(parsed, info.mtimeMs, now, { hasMd, hasJson, hasPatch });
  } catch {
    transcriptCache.delete(info.file);
    return null;
  }
}

const MAX_AGENT_DIR_DEPTH = 4;
const MAX_AGENT_DIRS = 200;

async function agentDirs(confined: string): Promise<string[]> {
  const dirs = [confined];
  let level = [confined];
  for (let depth = 0; depth < MAX_AGENT_DIR_DEPTH && level.length > 0; depth += 1) {
    const next: string[] = [];
    for (const dir of level) {
      let entries;
      try {
        entries = await readdir(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (!entry.isDirectory() || dirs.length >= MAX_AGENT_DIRS) continue;
        const child = join(dir, entry.name);
        dirs.push(child);
        next.push(child);
      }
    }
    level = next;
  }
  return dirs;
}

async function mapPool<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      for (let index = next++; index < items.length; index = next++) {
        results[index] = await fn(items[index]!);
      }
    }),
  );
  return results;
}

async function readParentTaskBatch(sessionFile: string): Promise<Set<string>> {
  try {
    const version = await regularFileStat(sessionFile);
    if (version === null) throw new Error("not a regular file");
    const cached = parentBatchCache.get(sessionFile);
    if (cached !== undefined && cached.mtimeMs === version.mtimeMs && cached.size === version.size) {
      remember(parentBatchCache, sessionFile, cached, MAX_CACHED_PARENT_BATCHES);
      return cached.batch;
    }
    const batch = parseLatestTaskAgents(await readLines(sessionFile, 4_000_000));
    remember(
      parentBatchCache,
      sessionFile,
      { mtimeMs: version.mtimeMs, size: version.size, batch },
      MAX_CACHED_PARENT_BATCHES,
    );
    return batch;
  } catch {
    parentBatchCache.delete(sessionFile);
    return new Set();
  }
}

/** The OMP session uuid: the part of `<timestamp>_<uuid>` after the last `_`. */
export function sessionUuidFromDir(artifactsDir: string, p: PathFlavor = NATIVE_PATH): string {
  const name = p.basename(artifactsDir);
  return name.slice(name.lastIndexOf("_") + 1);
}

// ============================================================================
// OpenCode SQLite reads
// ============================================================================

const MAX_MESSAGES_PER_SESSION = 5000;
const MAX_AGENT_ROWS = 500;

export function dbPath(): string {
  if (process.env.OPENCODE_DB !== undefined && process.env.OPENCODE_DB !== "") {
    return process.env.OPENCODE_DB;
  }
  const dataHome =
    process.env.XDG_DATA_HOME !== undefined && process.env.XDG_DATA_HOME !== ""
      ? process.env.XDG_DATA_HOME
      : join(homedir(), ".local", "share");
  return join(dataHome, "opencode", "opencode.db");
}

function openDb(path: string): DatabaseSync {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    db.exec("PRAGMA busy_timeout = 2000");
  } catch {
    // best effort
  }
  return db;
}

function withDb<T>(run: (db: DatabaseSync) => T): T {
  const db = openDb(dbPath());
  try {
    return run(db);
  } finally {
    db.close();
  }
}

type Row = Record<string, unknown>;

const rowStr = (value: unknown): string | null => (typeof value === "string" ? value : null);
const rowNum = (value: unknown): number => (typeof value === "number" ? value : Number(value ?? 0));
const rowNullableNum = (value: unknown): number | null =>
  value === null || value === undefined ? null : typeof value === "number" ? value : Number(value);

function toSessionRow(row: Row): SessionRow {
  return {
    id: rowStr(row.id) ?? "",
    parent_id: rowStr(row.parent_id),
    title: rowStr(row.title),
    directory: rowStr(row.directory) ?? "",
    agent: rowStr(row.agent),
    model: rowStr(row.model),
    cost: rowNum(row.cost),
    tokens_input: rowNum(row.tokens_input),
    tokens_output: rowNum(row.tokens_output),
    tokens_reasoning: rowNum(row.tokens_reasoning),
    tokens_cache_read: rowNum(row.tokens_cache_read),
    tokens_cache_write: rowNum(row.tokens_cache_write),
    time_created: rowNum(row.time_created),
    time_updated: rowNum(row.time_updated),
    time_busy: rowNullableNum(row.time_busy),
    time_idle: rowNullableNum(row.time_idle),
    idle_outcome: rowStr(row.idle_outcome),
  };
}

function toMessageRow(row: Row): MessageRow {
  return {
    id: rowStr(row.id) ?? "",
    seq: rowNum(row.seq),
    type: rowStr(row.type) ?? "",
    data: rowStr(row.data) ?? "{}",
    time_created: rowNum(row.time_created),
  };
}

function findOpenCodeSession(db: DatabaseSync, sessionId: string): SessionRow | null {
  const row = db
    .prepare(
      "SELECT id, parent_id, title, directory, agent, model, cost, tokens_input, tokens_output, tokens_reasoning, tokens_cache_read, tokens_cache_write, time_created, time_updated, time_busy, time_idle, idle_outcome FROM session_v2 WHERE id = ?",
    )
    .get(sessionId) as Row | undefined;
  return row === undefined ? null : toSessionRow(row);
}

function listOpenCodeChildren(db: DatabaseSync, rootId: string): SessionRow[] {
  const rows = db
    .prepare(
      `WITH RECURSIVE tree(id) AS (
         SELECT id FROM session_v2 WHERE parent_id = ?
         UNION
         SELECT s.id FROM session_v2 s JOIN tree t ON s.parent_id = t.id
       )
       SELECT s.id, s.parent_id, s.title, s.directory, s.agent, s.model, s.cost,
              s.tokens_input, s.tokens_output, s.tokens_reasoning,
              s.tokens_cache_read, s.tokens_cache_write,
              s.time_created, s.time_updated, s.time_busy, s.time_idle, s.idle_outcome
       FROM session_v2 s JOIN tree t ON s.id = t.id
       LIMIT ?`,
    )
    .all(rootId, MAX_AGENT_ROWS) as Row[];
  return rows.map(toSessionRow);
}

function loadOpenCodeMessages(db: DatabaseSync, sessionId: string): MessageRow[] {
  const rows = db
    .prepare(
      `SELECT id, seq, type, data, time_created FROM (
         SELECT id, seq, type, data, time_created FROM session_message
         WHERE session_id = ? ORDER BY seq DESC LIMIT ?
       ) ORDER BY seq ASC`,
    )
    .all(sessionId, MAX_MESSAGES_PER_SESSION) as Row[];
  return rows.map(toMessageRow);
}

function isOpenCodeDescendant(db: DatabaseSync, rootId: string, agentId: string): boolean {
  if (rootId === agentId) return true;
  const row = db
    .prepare(
      `WITH RECURSIVE tree(id) AS (
         SELECT id FROM session_v2 WHERE parent_id = ?
         UNION
         SELECT s.id FROM session_v2 s JOIN tree t ON s.parent_id = t.id
       )
       SELECT 1 AS found FROM tree WHERE id = ? LIMIT 1`,
    )
    .get(rootId, agentId) as Row | undefined;
  return row !== undefined;
}

function countOpenCodeDescendants(db: DatabaseSync, rootId: string): number {
  const row = db
    .prepare(
      `WITH RECURSIVE tree(id) AS (
         SELECT id FROM session_v2 WHERE parent_id = ?
         UNION
         SELECT s.id FROM session_v2 s JOIN tree t ON s.parent_id = t.id
       )
       SELECT COUNT(*) AS n FROM tree`,
    )
    .get(rootId) as Row | undefined;
  return row === undefined ? 0 : rowNum(row.n);
}

function listOpenCodeRootSessions(db: DatabaseSync, limit: number) {
  const rows = db
    .prepare(
      `SELECT id, title, directory, time_updated FROM session_v2
       WHERE parent_id IS NULL ORDER BY time_updated DESC LIMIT ?`,
    )
    .all(limit) as Row[];
  const out = [];
  for (const row of rows) {
    const id = rowStr(row.id);
    if (id === null) continue;
    out.push({
      dir: rowStr(row.directory) ?? "",
      sessionUuid: id,
      sessionFile: dbPath(),
      lastModifiedAtMs: rowNum(row.time_updated),
      agentCount: countOpenCodeDescendants(db, id),
    });
  }
  return out;
}

// ============================================================================
// Watch state (OMP dirs and OpenCode database dirs)
// ============================================================================

type WatchState = {
  subscription: { dispose(): Promise<void> };
  lease: { dispose(): Promise<void> };
  lastUsedAtMs: number;
};

const ompWatches = new Map<string, WatchState>();
const opencodeWatches = new Map<string, WatchState>();

/** Bumped by dispose(). In-flight starts under an older generation release themselves. */
let generation = 0;

const WATCH_IDLE_MS = 5 * 60_000;
const WATCH_SWEEP_INTERVAL_MS = 60_000;
let sweepTimer: ReturnType<typeof setInterval> | null = null;

function stopSweepTimer(): void {
  if (sweepTimer === null) return;
  clearInterval(sweepTimer);
  sweepTimer = null;
}

function ensureSweepTimer(): void {
  if (sweepTimer !== null) return;
  sweepTimer = setInterval(() => {
    void sweepIdleWatches(Date.now());
  }, WATCH_SWEEP_INTERVAL_MS);
  sweepTimer.unref();
}

async function releaseWatch(state: WatchState): Promise<void> {
  await Promise.allSettled([state.subscription.dispose(), state.lease.dispose()]);
}

/** Release every watch (OMP or OpenCode) not used for more than WATCH_IDLE_MS before `now`. */
export async function sweepIdleWatches(now: number): Promise<void> {
  const idleOmp: Array<[string, WatchState]> = [];
  for (const entry of ompWatches) {
    if (now - entry[1].lastUsedAtMs > WATCH_IDLE_MS) idleOmp.push(entry);
  }
  for (const [key] of idleOmp) {
    ompWatches.delete(key);
    dropSessionCache(key);
  }
  const idleOpenCode: Array<[string, WatchState]> = [];
  for (const entry of opencodeWatches) {
    if (now - entry[1].lastUsedAtMs > WATCH_IDLE_MS) idleOpenCode.push(entry);
  }
  for (const [key] of idleOpenCode) opencodeWatches.delete(key);
  if (ompWatches.size === 0 && opencodeWatches.size === 0) stopSweepTimer();
  await Promise.all([...idleOmp, ...idleOpenCode].map(([, state]) => releaseWatch(state)));
}

function touchOmpWatch(confined: string): void {
  const state = ompWatches.get(confined);
  if (state !== undefined) state.lastUsedAtMs = Date.now();
}

function touchOpenCodeWatch(path: string): void {
  const state = opencodeWatches.get(path);
  if (state !== undefined) state.lastUsedAtMs = Date.now();
}

/** A changed path matters to OpenCode rosters only for the DB or its WAL. */
export function isDatabaseArtifact(file: string): boolean {
  const name = basename(file);
  return name === "opencode.db" || name === "opencode.db-wal" || name === "opencode.db-shm";
}

const pendingWatches = new Map<string, Promise<void>>();

async function startOmpWatch(
  context: ExperimentalHostRpcContext<typeof hostSignals>,
  sessionUuid: string,
  artifactsDir: string,
  startedIn: number,
): Promise<void> {
  if (startedIn !== generation) return;
  if (ompWatches.has(artifactsDir)) return;
  const pendingKey = `omp:${artifactsDir}`;
  const inflight = pendingWatches.get(pendingKey);
  if (inflight !== undefined) return inflight;
  const created = (async () => {
    const subscription = await context.experimental_watch(
      { rootPath: artifactsDir, debounceMs: 400, maxWaitMs: 1500 },
      async (event) => {
        if (event.kind !== "changed") {
          await context.experimental_emitSignal("omp_changed", { sessionUuid, paths: [] });
          return;
        }
        const paths = event.changes
          .map((change) => change.path)
          .filter((file) => isAgentArtifact(file));
        if (paths.length === 0) return;
        await context.experimental_emitSignal("omp_changed", { sessionUuid, paths });
      },
    );
    if (startedIn !== generation) {
      await subscription.dispose();
      return;
    }
    const lease = context.experimental_retainWorker();
    ompWatches.set(artifactsDir, { subscription, lease, lastUsedAtMs: Date.now() });
    ensureSweepTimer();
  })();
  pendingWatches.set(pendingKey, created);
  try {
    await created;
  } finally {
    pendingWatches.delete(pendingKey);
  }
}

async function startOpenCodeWatch(
  context: ExperimentalHostRpcContext<typeof hostSignals>,
  path: string,
  startedIn: number,
): Promise<void> {
  if (startedIn !== generation) return;
  if (opencodeWatches.has(path)) return;
  const pendingKey = `opencode:${path}`;
  const inflight = pendingWatches.get(pendingKey);
  if (inflight !== undefined) return inflight;
  const created = (async () => {
    const rootPath = dirname(path);
    const subscription = await context.experimental_watch(
      { rootPath, debounceMs: 250, maxWaitMs: 1200 },
      async (event) => {
        if (event.kind !== "changed") {
          await context.experimental_emitSignal("opencode_changed", { dbPath: path, paths: [] });
          return;
        }
        const paths = event.changes
          .map((change) => change.path)
          .filter((file) => isDatabaseArtifact(file));
        if (paths.length === 0) return;
        await context.experimental_emitSignal("opencode_changed", { dbPath: path, paths });
      },
    );
    if (startedIn !== generation) {
      await subscription.dispose();
      return;
    }
    const lease = context.experimental_retainWorker();
    opencodeWatches.set(path, { subscription, lease, lastUsedAtMs: Date.now() });
    ensureSweepTimer();
  })();
  pendingWatches.set(pendingKey, created);
  try {
    await created;
  } finally {
    pendingWatches.delete(pendingKey);
  }
}

function validateOpenCodeId(value: string, label: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/.test(value)) {
    throw new Error(`invalid ${label}: ${value}`);
  }
  return value;
}

// ============================================================================
// Host entry
// ============================================================================

export default experimental_defineHostEntry({
  contract: hostContract,
  experimental_signals: hostSignals,
  handlers: {
    // ---- OMP ----
    async omp_hostInfo() {
      const root = sessionsRoot();
      return { sessionsRoot: root, exists: await pathExists(root) };
    },

    async omp_sessions_list({ limit }) {
      const sessions = await listSessions();
      let remaining = limit;
      const out: Array<{
        dir: string;
        sessionUuid: string;
        sessionFile: string;
        artifactsDir: string;
        lastModifiedAtMs: number;
        agentCount: number;
      }> = [];
      for (const session of sessions) {
        if (remaining <= 0) break;
        remaining -= 1;
        const agentFiles = await listAgentFiles(session.artifactsDir);
        out.push({
          dir: session.dir,
          sessionUuid: session.sessionUuid,
          sessionFile: session.sessionFile,
          artifactsDir: session.artifactsDir,
          lastModifiedAtMs: session.lastModifiedAtMs,
          agentCount: agentFiles.length,
        });
      }
      return { sessions: out };
    },

    async omp_session_find({ uuid }) {
      const root = sessionsRoot();
      let workspaces;
      try {
        workspaces = await readdir(root, { withFileTypes: true });
      } catch {
        return { artifactsDir: null };
      }
      for (const ws of workspaces) {
        if (!ws.isDirectory()) continue;
        let entries;
        try {
          entries = await readdir(join(root, ws.name), { withFileTypes: true });
        } catch {
          continue;
        }
        const hit = entries.find(
          (entry) => entry.isDirectory() && entry.name.endsWith(`_${uuid}`),
        );
        if (hit) return { artifactsDir: join(root, ws.name, hit.name) };
      }
      return { artifactsDir: null };
    },

    async omp_agents_list({ artifactsDir }, context) {
      const startedIn = generation;
      const confined = await confinedArtifactsDir(artifactsDir);
      if (ompWatches.has(confined)) touchOmpWatch(confined);
      else {
        await startOmpWatch(context, sessionUuidFromDir(confined), confined, startedIn).catch(
          () => undefined,
        );
      }
      const now = Date.now();
      const sessionFile = `${confined}.jsonl`;
      const [agentFiles, latestBatch] = await Promise.all([
        listAgentFiles(confined),
        readParentTaskBatch(sessionFile),
      ]);
      pruneSessionCache(confined, new Set(agentFiles.map((info) => info.file)));
      const agents = (await mapPool(agentFiles, 8, (info) => readAgent(info, now))).flatMap((agent) =>
        agent === null ? [] : [agent],
      );
      const nestedByParent = new Map<string, string[]>();
      for (const agent of agents) {
        const dot = agent.id.indexOf(".");
        if (dot <= 0) continue;
        const parent = agent.id.slice(0, dot);
        const siblings = nestedByParent.get(parent) ?? [];
        siblings.push(agent.id);
        nestedByParent.set(parent, siblings);
      }
      for (const agent of agents) {
        agent.nested = nestedByParent.get(agent.id) ?? [];
        agent.spawnedInLatestBatch = latestBatch.size > 0 && latestBatch.has(agent.id);
      }
      agents.sort((a, b) => (b.lastActivityAtMs ?? 0) - (a.lastActivityAtMs ?? 0));
      return { agents };
    },

    async omp_agent_transcript({ artifactsDir, agentId }) {
      const confined = await confinedArtifactsDir(artifactsDir);
      touchOmpWatch(confined);
      const id = safeAgentId(agentId);
      for (const dir of await agentDirs(confined)) {
        const file = join(dir, `${id}.jsonl`);
        if ((await regularFileSize(file)) === null) continue;
        const lines = await readLines(file, 2_000_000);
        return parseOmpTranscript(lines);
      }
      throw new Error(`No transcript for agent ${id}`);
    },

    async omp_agent_output({ artifactsDir, agentId }) {
      const confined = await confinedArtifactsDir(artifactsDir);
      touchOmpWatch(confined);
      const id = safeAgentId(agentId);
      for (const dir of await agentDirs(confined)) {
        for (const kind of ["json", "md"] as const) {
          const file = join(dir, `${id}.${kind}`);
          if ((await regularFileSize(file)) === null) continue;
          const head = await readHead(file, 256 * 1024);
          if (head === null) continue;
          const clipped = clipOmpOutput(head.text);
          return { kind, content: clipped.content, truncated: clipped.truncated || head.truncated };
        }
      }
      throw new Error(`No output artifact for agent ${id}`);
    },

    async omp_agent_patch({ artifactsDir, agentId }) {
      const confined = await confinedArtifactsDir(artifactsDir);
      touchOmpWatch(confined);
      const id = safeAgentId(agentId);
      for (const dir of await agentDirs(confined)) {
        const file = join(dir, `${id}.patch`);
        if ((await regularFileSize(file)) === null) continue;
        const head = await readHead(file, 256 * 1024);
        if (head === null) continue;
        const clipped = clipOmpOutput(head.text);
        return { content: clipped.content, truncated: clipped.truncated || head.truncated };
      }
      throw new Error(`No patch for agent ${id}`);
    },

    // ---- OpenCode ----
    async opencode_hostInfo() {
      const path = dbPath();
      return { dbPath: path, exists: await pathExists(path) };
    },

    async opencode_sessions_list({ limit }) {
      return withDb((db) => ({
        sessions: listOpenCodeRootSessions(db, Math.min(limit, MAX_SESSION_SCAN)),
      }));
    },

    async opencode_agents_list({ sessionId }, context) {
      const startedIn = generation;
      const rootId = validateOpenCodeId(sessionId, "session id");
      const path = dbPath();
      if (!existsSync(path)) throw new Error(`OpenCode database not found at ${path}`);
      if (opencodeWatches.has(path)) touchOpenCodeWatch(path);
      else await startOpenCodeWatch(context, path, startedIn).catch(() => undefined);

      const now = Date.now();
      return withDb((db) => {
        const root = findOpenCodeSession(db, rootId);
        if (root === null) throw new Error(`OpenCode session ${rootId} not found`);
        const children = listOpenCodeChildren(db, rootId);
        const latestBatch = latestBatchChildren(loadOpenCodeMessages(db, rootId));
        const childIds = new Set(children.map((child) => child.id));
        const nestedByParent = new Map<string, string[]>();
        for (const child of children) {
          if (child.parent_id === null || !childIds.has(child.parent_id)) continue;
          const siblings = nestedByParent.get(child.parent_id) ?? [];
          siblings.push(child.id);
          nestedByParent.set(child.parent_id, siblings);
        }
        const agents = children.map((child) =>
          summarizeOpenCodeAgent(child, loadOpenCodeMessages(db, child.id), now, {
            spawnedInLatestBatch: latestBatch.has(child.id),
            nested: nestedByParent.get(child.id) ?? [],
          }),
        );
        agents.sort((a, b) => (b.lastActivityAtMs ?? 0) - (a.lastActivityAtMs ?? 0));
        return { agents };
      });
    },

    async opencode_agent_transcript({ sessionId, agentId }) {
      const rootId = validateOpenCodeId(sessionId, "session id");
      const id = validateOpenCodeId(agentId, "agent id");
      const path = dbPath();
      if (!existsSync(path)) throw new Error(`OpenCode database not found at ${path}`);
      touchOpenCodeWatch(path);
      return withDb((db) => {
        if (!isOpenCodeDescendant(db, rootId, id)) {
          throw new Error(`Session ${id} is not a subagent of ${rootId}`);
        }
        return parseOpenCodeTranscript(loadOpenCodeMessages(db, id));
      });
    },

    async opencode_agent_output({ sessionId, agentId }) {
      const rootId = validateOpenCodeId(sessionId, "session id");
      const id = validateOpenCodeId(agentId, "agent id");
      const path = dbPath();
      if (!existsSync(path)) throw new Error(`OpenCode database not found at ${path}`);
      touchOpenCodeWatch(path);
      return withDb((db) => {
        if (!isOpenCodeDescendant(db, rootId, id)) {
          throw new Error(`Session ${id} is not a subagent of ${rootId}`);
        }
        const output = opencodeFinalOutput(loadOpenCodeMessages(db, id));
        if (output === "") throw new Error(`No final output for agent ${id}`);
        const clipped = clipOpenCodeOutput(output);
        return { kind: "md" as const, ...clipped };
      });
    },
  },

  async dispose() {
    generation += 1;
    await Promise.allSettled([...pendingWatches.values()]);
    stopSweepTimer();
    const all = [...ompWatches.values(), ...opencodeWatches.values()];
    ompWatches.clear();
    opencodeWatches.clear();
    transcriptCache.clear();
    parentBatchCache.clear();
    await Promise.all(all.map(releaseWatch));
  },
});
