import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readSync, writeSync } from "node:fs";
import { join } from "node:path";
import { TodoResponsibilitySchema } from "@pa/shared";
import { canonicalizePath } from "@pa/shared/paths";
import { z } from "zod";
import { ensurePersonalAssistantDir, inspectPathSegments, PA_DIR } from "./fileMap";
import { assertGitIgnored, atomicTempName, ensureDirGitIgnored, PathSafetyError, readRegularFile, resolveSafePath } from "./safety";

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

export const WishStatusValueSchema = z.enum(["open", "partly", "done", "reopened"]);
export type WishStatusValue = z.infer<typeof WishStatusValueSchema>;

export const LogItemSchema = z.discriminatedUnion("kind", [
  z.object({
    id: z.string().min(1),
    kind: z.literal("todo.add"),
    file: z.string().min(1),
    heading: z.string().nullable().optional(),
    text: z.string(),
    owner: z.string().nullable().optional(),
    due: z.string().nullable().optional(),
    responsibility: TodoResponsibilitySchema.nullable().optional(),
    timing: z.string().nullable().optional(),
    noteId: z.int().positive().optional(),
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
  }),
  z.object({
    id: z.string().min(1),
    kind: z.literal("todo.delete"),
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

export const AppliedEventSchema = z.object({
  v: z.literal(1),
  eventId: z.string().min(1),
  type: z.literal("applied"),
  ts: z.string(),
  storedEventId: z.string().optional(),
  source: SourceRefSchema,
  itemId: z.string().min(1),
  kind: z.string().min(1),
  file: z.string().min(1),
  text: z.string().optional(),
  status: z.string().optional(),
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
}

// Reads all valid activity events from <project>/.personal-assistant/log/*.jsonl in chronological filename order.
export function readProjectLog(
  projectRoot: string,
  allowedRoots: readonly string[],
  homeDir?: string,
): { file: string; event: ActivityEvent }[] {
  const canonicalRoot = canonicalizePath(projectRoot, homeDir);
  if (inspectPathSegments(canonicalRoot, PA_LOG_DIR) !== "ok") return [];
  let logDir: string;
  try {
    logDir = resolveSafePath(join(canonicalRoot, PA_LOG_DIR), canonicalRoot, allowedRoots, homeDir);
  } catch {
    return [];
  }
  if (logDir !== join(canonicalRoot, PA_LOG_DIR)) return [];
  const stat = lstatSync(logDir, { throwIfNoEntry: false });
  if (!stat?.isDirectory()) return [];
  const files = readdirSync(logDir).filter((name) => LOG_FILE_NAME.test(name)).sort();
  const out: { file: string; event: ActivityEvent }[] = [];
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
    const raw = readRegularFile(absPath);
    if (!raw) continue;
    const text = raw.toString("utf8");
    for (const line of text.split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        const parsed = ActivityEventSchema.safeParse(JSON.parse(line));
        if (parsed.success) out.push({ file, event: parsed.data });
      } catch {
        // Ignore truncated or malformed JSONL tail lines after an abrupt crash.
      }
    }
  }
  return out;
}
