// Usage-field parsers ported from T3 Code (MIT, Copyright (c) 2026 T3 Tools Inc.); license text in packages/backend/LICENSE-T3CODE.txt.
import { type Database } from "bun:sqlite";
import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";

export type UsageProvider = "claude" | "codex";
export type UsageRecord = { timestampMs: number; model: string; input: number; output: number; cacheRead: number; cacheWrite: number };
export type CodexState = { model: string; lastTotal: string | null };

const CLAUDE_SYNTHETIC_MODEL = "<synthetic>";
const tokens = (value: unknown) => typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
const obj = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;

function timestamp(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function parse(line: string): Record<string, unknown> | undefined {
  try {
    return obj(JSON.parse(line));
  } catch {
    return undefined;
  }
}

// Claude Code repeats a message's usage per content block; the dedupe key lets callers count it once.
export function parseClaudeLine(line: string): (UsageRecord & { dedupeKey: string | null }) | null {
  if (!line.includes('"usage"')) return null;
  const record = parse(line);
  if (record?.type !== "assistant") return null;
  const message = obj(record.message);
  const usage = obj(message?.usage);
  const timestampMs = timestamp(record.timestamp);
  const model = typeof message?.model === "string" ? message.model : "";
  if (!usage || timestampMs === null || !model || model === CLAUDE_SYNTHETIC_MODEL) return null;
  const messageId = typeof message?.id === "string" ? message.id : null;
  const requestId = typeof record.requestId === "string" ? record.requestId : null;
  return {
    timestampMs, model, dedupeKey: messageId === null && requestId === null ? null : `${messageId ?? ""}:${requestId ?? ""}`,
    input: tokens(usage.input_tokens), output: tokens(usage.output_tokens),
    cacheRead: tokens(usage.cache_read_input_tokens), cacheWrite: tokens(usage.cache_creation_input_tokens),
  };
}

// Codex token_count events carry no model, so the model is carried forward from the latest turn_context.
export function parseCodexLine(line: string, state: CodexState): UsageRecord | null {
  if (!line.includes('"token_count"') && !line.includes('"turn_context"')) return null;
  const record = parse(line);
  const payload = obj(record?.payload);
  if (!record || !payload) return null;
  if (record.type === "turn_context") {
    if (typeof payload.model === "string" && payload.model) state.model = payload.model;
    return null;
  }
  if (payload.type !== "token_count") return null;
  const info = obj(payload.info);
  const last = obj(info?.last_token_usage);
  const timestampMs = timestamp(record.timestamp);
  if (!last || timestampMs === null || !state.model) return null;
  const total = info?.total_token_usage === undefined ? null : JSON.stringify(info.total_token_usage);
  if (total !== null && total === state.lastTotal) return null;
  state.lastTotal = total;
  const input = tokens(last.input_tokens);
  const output = tokens(last.output_tokens);
  if (input + output === 0) return null;
  const cacheRead = Math.min(tokens(last.cached_input_tokens), input);
  const cacheWrite = Math.min(tokens(last.cache_write_input_tokens), input - cacheRead);
  return { timestampMs, model: state.model, input: input - cacheRead - cacheWrite, output, cacheRead, cacheWrite };
}

function localDay(ms: number): string {
  const date = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function jsonlFiles(dir: string, depth = 0): string[] {
  if (depth > 6) return [];
  let entries: { name: string; isDirectory(): boolean; isFile(): boolean }[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries.flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return jsonlFiles(path, depth + 1);
    return entry.isFile() && entry.name.endsWith(".jsonl") ? [path] : [];
  });
}

// Splits a byte stream into lines without holding more than one partial line.
export async function* streamLines(stream: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
      buffer += decoder.decode(chunk.value, { stream: true });
      let newline = buffer.indexOf("\n");
      while (newline >= 0) {
        yield buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        newline = buffer.indexOf("\n");
      }
    }
    if (buffer) yield buffer;
  } finally {
    reader.releaseLock();
  }
}

const lines = (path: string) => streamLines(Bun.file(path).stream());

type Aggregate = Omit<UsageRecord, "timestampMs" | "model">;
export type FileUsage = { sums: Map<string, Aggregate>; messages: Map<string, UsageRecord> };

// Per-day/model sums of one transcript, plus its Claude messages by dedupe key, which other files may repeat.
export async function aggregateFile(path: string, provider: UsageProvider): Promise<FileUsage> {
  const sums = new Map<string, Aggregate>();
  const add = (record: UsageRecord) => {
    const key = `${localDay(record.timestampMs)}\u0000${record.model}`;
    const sum = sums.get(key) ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    sum.input += record.input;
    sum.output += record.output;
    sum.cacheRead += record.cacheRead;
    sum.cacheWrite += record.cacheWrite;
    sums.set(key, sum);
  };
  if (provider === "codex") {
    const state: CodexState = { model: "", lastTotal: null };
    for await (const line of lines(path)) {
      const record = parseCodexLine(line, state);
      if (record) add(record);
    }
    return { sums, messages: new Map() };
  }
  const seen = new Map<string, UsageRecord>();
  for await (const line of lines(path)) {
    const record = parseClaudeLine(line);
    if (!record) continue;
    if (record.dedupeKey === null) {
      add(record);
      continue;
    }
    const previous = seen.get(record.dedupeKey);
    seen.set(record.dedupeKey, previous ? {
      ...previous, input: Math.max(previous.input, record.input), output: Math.max(previous.output, record.output),
      cacheRead: Math.max(previous.cacheRead, record.cacheRead), cacheWrite: Math.max(previous.cacheWrite, record.cacheWrite),
    } : record);
  }
  return { sums, messages: seen };
}

const fileKey = (path: string) => Bun.CryptoHasher.hash("sha256", path, "hex");

// Rescans only transcripts whose size or mtime changed; rows are keyed by a path hash, never the path itself.
export async function scanUsage(db: Database, sources: readonly { provider: UsageProvider; dir: string }[]): Promise<number> {
  const known = db.query<{ size: number; mtime_ms: number }, [string]>("SELECT size, mtime_ms FROM usage_scan_files WHERE file_key = ?");
  let scanned = 0;
  for (const { provider, dir } of sources) {
    for (const path of jsonlFiles(dir)) {
      let stat: { size: number; mtimeMs: number };
      try {
        stat = statSync(path);
      } catch {
        continue;
      }
      const key = fileKey(`${provider}:${path}`);
      const mtime = Math.floor(stat.mtimeMs);
      const previous = known.get(key);
      if (previous?.size === stat.size && previous.mtime_ms === mtime) continue;
      let usage: FileUsage;
      try {
        usage = await aggregateFile(path, provider);
      } catch {
        continue;
      }
      db.transaction(() => {
        db.run(`INSERT INTO usage_scan_files (file_key, size, mtime_ms) VALUES (?, ?, ?)
          ON CONFLICT(file_key) DO UPDATE SET size = excluded.size, mtime_ms = excluded.mtime_ms`, [key, stat.size, mtime]);
        db.run("DELETE FROM usage_history WHERE file_key = ?", [key]);
        db.run("DELETE FROM usage_claude_messages WHERE file_key = ?", [key]);
        for (const [group, sum] of usage.sums) {
          const [day, model] = group.split("\u0000");
          db.run(`INSERT INTO usage_history (file_key, day, provider, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)`, [key, day ?? "", provider, model ?? "", sum.input, sum.output, sum.cacheRead, sum.cacheWrite]);
        }
        // A message another transcript already counted keeps that file's row.
        for (const [dedupeKey, m] of usage.messages) {
          db.run(`INSERT INTO usage_claude_messages (dedupe_key, file_key, day, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(dedupe_key) DO NOTHING`,
          [dedupeKey, key, localDay(m.timestampMs), m.model, m.input, m.output, m.cacheRead, m.cacheWrite]);
        }
      })();
      scanned++;
    }
  }
  return scanned;
}
