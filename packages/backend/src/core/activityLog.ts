import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readSync, writeSync } from "node:fs";
import { join } from "node:path";
import { ItemCategorySchema, TodoResponsibilitySchema, TodoStatusSchema, WishCoverageSchema } from "@pa/shared";
import { canonicalizePath } from "@pa/shared/paths";
import { z } from "zod";
import { ensurePersonalAssistantDir, inspectPathSegments, PA_DIR } from "./fileMap";
import { assertGitIgnored, atomicTempName, ensureDirGitIgnored, PathSafetyError, resolveSafePath } from "./safety";

export const PA_LOG_DIR = `${PA_DIR}/log`;
const LOG_FILE_NAME = /^\d{4}-\d{2}\.jsonl$/;

export const SourceRefSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("meeting"),
    noteId: z.number().int(),
    title: z.string().nullable().optional(),
    occurredAt: z.string(),
  }),
  z.object({
    kind: z.literal("thread"),
    threadId: z.string().min(1),
    inboxEntryId: z.string().min(1).optional(),
    title: z.string().nullable().optional(),
    link: z.string().nullable().optional(),
    occurredAt: z.string(),
  }),
  z.object({
    kind: z.literal("app"),
    session: z.string().nullable().optional(),
    occurredAt: z.string(),
  }),
  z.object({
    kind: z.literal("file"),
    occurredAt: z.string(),
  }),
]);
export type SourceRef = z.infer<typeof SourceRefSchema>;

// The source link the writer appended to wishes it added before the source became a chip from item metadata.
function wishSourceLinkSuffix(source: SourceRef | undefined): string {
  const label = (title: string | null | undefined, fallback: string) => (title ?? "").replace(/[\[\]\r\n]+/g, " ").trim() || fallback;
  if (source?.kind === "thread") return source.link && !/[\s<>]/.test(source.link) ? ` ([${label(source.title, "source")}](<${source.link}>))` : "";
  if (source?.kind === "meeting") return ` ([${label(source.title, "meeting")}](<pa-meeting://${source.noteId}>))`;
  return "";
}

// The legacy headline body of a wish added with a source link, unless the text already links a PA or T3 source.
export function wishHeadlineWithSource(cleanText: string, source: SourceRef | undefined): string {
  const hasSourceLink = /(?:pa-meeting:\/\/\d+|t3-thread:\/\/|app\.t3\.codes\/threads\/)/.test(cleanText);
  return hasSourceLink ? cleanText : `${cleanText}${wishSourceLinkSuffix(source)}`;
}

export const ActiveWishStatusSchema = z.enum(["open", "partly", "done"]);
export type ActiveWishStatus = z.infer<typeof ActiveWishStatusSchema>;
// Retains legacy "reopened" for parsing historical JSONL logs; new writes emit only 3 active statuses.
export const WishStatusValueSchema = z.enum(["open", "partly", "done", "parked", "reopened"]);
export type WishStatusValue = z.infer<typeof WishStatusValueSchema>;

export const LogItemSchema = z.discriminatedUnion("kind", [
  z.object({
    id: z.string().min(1),
    kind: z.literal("todo.add"),
    file: z.string().min(1),
    heading: z.string().nullable().optional(),
    text: z.string(),
    status: TodoStatusSchema.optional(),
    owner: z.string().nullable().optional(),
    due: z.string().nullable().optional(),
    responsibility: TodoResponsibilitySchema.nullable().optional(),
    timing: z.string().nullable().optional(),
    noteId: z.int().positive().optional(),
    wishIds: z.array(z.string().min(1)).optional(),
    wishCoverage: WishCoverageSchema.optional(),
    category: ItemCategorySchema.nullable().optional(),
    waitingOnUser: z.boolean().optional(),
    waitingOn: z.string().max(80).optional(),
    quote: z.string().nullable().optional(),
  }),
  z.object({
    id: z.string().min(1),
    kind: z.literal("todo.done"),
    file: z.string().min(1),
    text: z.string().optional(),
    from: z.boolean().optional(),
    quote: z.string().nullable().optional(),
  }),
  z.object({
    id: z.string().min(1),
    kind: z.literal("todo.set"),
    file: z.string().min(1),
    text: z.string().optional(),
    done: z.boolean().optional(),
    status: TodoStatusSchema.optional(),
  }),
  z.object({
    id: z.string().min(1),
    kind: z.literal("todo.delete"),
    file: z.string().min(1),
    text: z.string().optional(),
  }),
  z.object({
    id: z.string().min(1),
    kind: z.literal("todo.restore"),
    file: z.string().min(1),
    text: z.string().optional(),
  }),
  z.object({
    id: z.string().min(1),
    kind: z.literal("wish.add"),
    file: z.string().min(1),
    heading: z.string().nullable().optional(),
    text: z.string(),
    status: WishStatusValueSchema.optional(),
    requester: z.string().nullable().optional(),
    category: ItemCategorySchema.nullable().optional(),
    waitingOnUser: z.boolean().optional(),
    waitingOn: z.string().max(80).optional(),
    quote: z.string().nullable().optional(),
  }),
  z.object({
    id: z.string().min(1),
    kind: z.literal("wish.status"),
    file: z.string().min(1),
    from: WishStatusValueSchema.optional(),
    status: WishStatusValueSchema,
    quote: z.string().nullable().optional(),
  }),
  z.object({
    id: z.string().min(1),
    kind: z.literal("wish.detail"),
    file: z.string().min(1),
    text: z.string(),
    quote: z.string().nullable().optional(),
  }),
  z.object({
    id: z.string().min(1),
    kind: z.literal("wish.set"),
    file: z.string().min(1),
    text: z.string().optional(),
    status: WishStatusValueSchema.optional(),
  }),
  z.object({
    id: z.string().min(1),
    kind: z.literal("wish.delete"),
    file: z.string().min(1),
    text: z.string().optional(),
  }),
  z.object({
    id: z.string().min(1),
    kind: z.literal("progress.add"),
    file: z.string().min(1),
    date: z.string(),
    event: z.string(),
    quote: z.string().nullable().optional(),
  }),
]);
export type LogItem = z.infer<typeof LogItemSchema>;

export const StoredEventSchema = z.object({
  v: z.literal(1),
  eventId: z.string().min(1),
  type: z.literal("stored"),
  ts: z.string(),
  source: SourceRefSchema,
  items: z.array(LogItemSchema),
  removeIds: z.array(z.string()).optional(),
  clearTimeline: z.boolean().optional(),
  expectedTimelineHash: z.string().nullable().optional(),
  migrated: z.boolean().optional(),
});

export const FieldChangeSchema = z.object({
  field: z.string(),
  before: z.string().nullable(),
  after: z.string().nullable(),
});
export type FieldChange = z.infer<typeof FieldChangeSchema>;

export const AppliedEventSchema = z.object({
  v: z.literal(1),
  eventId: z.string().min(1),
  type: z.literal("applied"),
  changes: z.array(FieldChangeSchema).optional(),
  relatedWishIds: z.array(z.string()).optional(),
  ts: z.string(),
  storedEventId: z.string().optional(),
  source: SourceRefSchema,
  itemId: z.string().min(1),
  kind: z.string().min(1),
  file: z.string().min(1),
  text: z.string().optional(),
  status: z.string().optional(),
  run: z.array(z.string()).optional(),
  migrated: z.boolean().optional(),
});

export const SkippedEventSchema = z.object({
  v: z.literal(1),
  eventId: z.string().min(1),
  type: z.literal("skipped"),
  ts: z.string(),
  storedEventId: z.string().optional(),
  source: SourceRefSchema,
  itemId: z.string().optional(),
  kind: z.string().optional(),
  file: z.string().optional(),
  reason: z.string().min(1),
  migrated: z.boolean().optional(),
});

export const UndoneEventSchema = z.object({
  v: z.literal(1),
  eventId: z.string().min(1),
  type: z.literal("undone"),
  changes: z.array(FieldChangeSchema).optional(),
  relatedWishIds: z.array(z.string()).optional(),
  ts: z.string(),
  targetEventId: z.string().optional(),
  source: SourceRefSchema,
  itemId: z.string().min(1),
  itemKind: z.string().optional(),
  restoredStatus: z.string().optional(),
  text: z.string().optional(),
  file: z.string().optional(),
  reason: z.string().optional(),
  normalizedQuote: z.string().optional(),
  run: z.array(z.string()).optional(),
});

export const ActivityEventSchema = z.discriminatedUnion("type", [
  StoredEventSchema,
  AppliedEventSchema,
  SkippedEventSchema,
  UndoneEventSchema,
]);
export type ActivityEvent = z.infer<typeof ActivityEventSchema>;
export type StoredEvent = z.infer<typeof StoredEventSchema>;
export type AppliedEvent = z.infer<typeof AppliedEventSchema>;
export type SkippedEvent = z.infer<typeof SkippedEventSchema>;
export type UndoneEvent = z.infer<typeof UndoneEventSchema>;

export function sourceIdOf(source: SourceRef): string {
  if (source.kind === "meeting") return String(source.noteId);
  if (source.kind === "thread") return source.threadId;
  if (source.kind === "app") return source.session ?? "app";
  return "scan";
}

export function normalizeQuote(text: string): string {
  return text
    .replace(/[\u2018\u2019\u201A\u201B]/g, "'")
    .replace(/[\u201C\u201D\u201E\u201F]/g, '"')
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

function monthFileName(ts: string): string {
  const match = /^(\d{4}-\d{2})/.exec(ts);
  if (match) return `${match[1]}.jsonl`;
  const now = new Date();
  return `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}.jsonl`;
}

let logAppended: (() => void) | null = null;

// One listener hears every appended batch from any writer (app edits, extraction, undo); main.ts debounces it.
export function onLogAppended(listener: (() => void) | null): void {
  logAppended = listener;
}

// Appends activity events to <project>/.personal-assistant/log/YYYY-MM.jsonl under full confinement and Git-ignore checks.
export function appendLogEvents(
  projectRoot: string,
  projectId: string,
  allowedRoots: readonly string[],
  events: readonly ActivityEvent[],
  homeDir?: string,
): void {
  if (events.length === 0) return;
  const canonicalRoot = canonicalizePath(projectRoot, homeDir);
  if (inspectPathSegments(canonicalRoot, PA_DIR) !== "ok" || inspectPathSegments(canonicalRoot, PA_LOG_DIR) !== "ok") {
    throw new PathSafetyError(".personal-assistant/log is a symlink or invalid");
  }
  const paDir = ensurePersonalAssistantDir(canonicalRoot, projectId, allowedRoots, homeDir);
  const logDir = resolveSafePath(join(canonicalRoot, PA_LOG_DIR), canonicalRoot, allowedRoots, homeDir);
  if (logDir !== join(canonicalRoot, PA_LOG_DIR)) {
    throw new PathSafetyError(".personal-assistant/log path is redirected");
  }
  const dirStat = lstatSync(logDir, { throwIfNoEntry: false });
  if (dirStat && !dirStat.isDirectory()) throw new PathSafetyError(".personal-assistant/log is not a directory");
  const byFile = new Map<string, string[]>();
  for (const event of events) {
    const file = monthFileName(event.ts);
    const bucket = byFile.get(file) ?? [];
    bucket.push(JSON.stringify(event));
    byFile.set(file, bucket);
  }
  const probeTemp = atomicTempName();
  for (const [fileName, lines] of byFile) {
    const relPath = `${PA_LOG_DIR}/${fileName}`;
    if (inspectPathSegments(canonicalRoot, relPath) !== "ok") {
      throw new PathSafetyError(`Activity log ${fileName} is a symlink or invalid`);
    }
    const absPath = resolveSafePath(join(canonicalRoot, relPath), canonicalRoot, allowedRoots, homeDir);
    if (absPath !== join(canonicalRoot, relPath)) {
      throw new PathSafetyError(`Activity log ${fileName} is redirected`);
    }
    ensureDirGitIgnored(absPath, probeTemp, paDir);
    mkdirSync(logDir, { recursive: true, mode: 0o700 });
    assertGitIgnored(absPath);
    const fd = openSync(absPath, constants.O_CREAT | constants.O_APPEND | constants.O_RDWR | constants.O_NOFOLLOW, 0o600);
    try {
      // If a prior crash left a truncated tail without a trailing newline, start the new record on a fresh line.
      let prefix = "";
      const size = fstatSync(fd).size;
      if (size > 0) {
        const lastByte = Buffer.alloc(1);
        if (readSync(fd, lastByte, 0, 1, size - 1) === 1 && lastByte[0] !== 0x0a) prefix = "\n";
      }
      const payload = `${prefix}${lines.join("\n")}\n`;
      writeSync(fd, payload, undefined, "utf8");
    } finally {
      closeSync(fd);
    }
  }
  logAppended?.();
}

export type LogFileCursor = {
  byteOffset: number;
  mtimeMs: number;
};

export type IncrementalLogRead = {
  events: { file: string; event: ActivityEvent }[];
  cursors: { file: string; byteOffset: number; mtimeMs: number }[];
};

function parseLogChunk(
  file: string,
  buf: Buffer,
  startOffset: number,
  out: { file: string; event: ActivityEvent }[],
): number {
  if (buf.length === 0) return startOffset;
  const text = buf.toString("utf8");
  const endsWithNewline = buf[buf.length - 1] === 0x0a;
  const rawLines = text.split(/\r?\n/);
  const completeCount = endsWithNewline ? rawLines.length : rawLines.length - 1;
  for (let i = 0; i < completeCount; i++) {
    const line = rawLines[i] ?? "";
    if (!line.trim()) continue;
    try {
      const parsed = ActivityEventSchema.safeParse(JSON.parse(line));
      if (parsed.success) out.push({ file, event: parsed.data });
    } catch {
      // Ignore malformed JSONL lines.
    }
  }
  if (endsWithNewline) return startOffset + buf.length;
  const tail = rawLines[rawLines.length - 1] ?? "";
  if (!tail.trim()) return startOffset + buf.length;
  try {
    const parsed = ActivityEventSchema.safeParse(JSON.parse(tail));
    if (parsed.success) {
      out.push({ file, event: parsed.data });
      return startOffset + buf.length;
    }
  } catch {
    // Keep cursor before an incomplete trailing line so it is re-read once finished.
  }
  const lastNewline = buf.lastIndexOf(0x0a);
  return lastNewline >= 0 ? startOffset + lastNewline + 1 : startOffset;
}

// Reads only appended or modified JSONL log bytes using per-file cursors, skipping unchanged files without opening them.
export function readProjectLogIncremental(
  projectRoot: string,
  allowedRoots: readonly string[],
  cursors: ReadonlyMap<string, LogFileCursor>,
  homeDir?: string,
): IncrementalLogRead {
  const canonicalRoot = canonicalizePath(projectRoot, homeDir);
  if (inspectPathSegments(canonicalRoot, PA_LOG_DIR) !== "ok") return { events: [], cursors: [] };
  let logDir: string;
  try {
    logDir = resolveSafePath(join(canonicalRoot, PA_LOG_DIR), canonicalRoot, allowedRoots, homeDir);
  } catch {
    return { events: [], cursors: [] };
  }
  if (logDir !== join(canonicalRoot, PA_LOG_DIR)) return { events: [], cursors: [] };
  const stat = lstatSync(logDir, { throwIfNoEntry: false });
  if (!stat?.isDirectory()) return { events: [], cursors: [] };
  const files = readdirSync(logDir).filter((name) => LOG_FILE_NAME.test(name)).sort();
  const events: { file: string; event: ActivityEvent }[] = [];
  const updatedCursors: { file: string; byteOffset: number; mtimeMs: number }[] = [];
  for (const file of files) {
    const relPath = `${PA_LOG_DIR}/${file}`;
    if (inspectPathSegments(canonicalRoot, relPath) !== "ok") continue;
    let absPath: string;
    try {
      absPath = resolveSafePath(join(canonicalRoot, relPath), canonicalRoot, allowedRoots, homeDir);
    } catch {
      continue;
    }
    if (absPath !== join(canonicalRoot, relPath)) continue;
    const fileStat = lstatSync(absPath, { throwIfNoEntry: false });
    if (!fileStat?.isFile()) continue;
    const mtimeMs = Math.round(fileStat.mtimeMs);
    const prev = cursors.get(file);
    if (prev && prev.byteOffset === fileStat.size && prev.mtimeMs === mtimeMs) continue;
    let fd: number;
    try {
      fd = openSync(absPath, constants.O_RDONLY | constants.O_NOFOLLOW);
    } catch {
      continue;
    }
    try {
      const fdStat = fstatSync(fd);
      if (!fdStat.isFile()) continue;
      const actualMtime = Math.round(fdStat.mtimeMs);
      const size = fdStat.size;
      if (prev && prev.byteOffset === size && prev.mtimeMs === actualMtime) continue;
      const startOffset = prev && size > prev.byteOffset ? prev.byteOffset : 0;
      const toRead = size - startOffset;
      let nextOffset = startOffset;
      if (toRead > 0) {
        const buf = Buffer.allocUnsafe(toRead);
        let filled = 0;
        while (filled < toRead) {
          const n = readSync(fd, buf, filled, toRead - filled, startOffset + filled);
          if (n <= 0) break;
          filled += n;
        }
        nextOffset = parseLogChunk(file, filled === toRead ? buf : buf.subarray(0, filled), startOffset, events);
      }
      updatedCursors.push({ file, byteOffset: nextOffset, mtimeMs: actualMtime });
    } finally {
      closeSync(fd);
    }
  }
  return { events, cursors: updatedCursors };
}

// Reads all valid activity events from <project>/.personal-assistant/log/*.jsonl in chronological filename order.
export function readProjectLog(
  projectRoot: string,
  allowedRoots: readonly string[],
  homeDir?: string,
): { file: string; event: ActivityEvent }[] {
  return readProjectLogIncremental(projectRoot, allowedRoots, new Map(), homeDir).events;
}
