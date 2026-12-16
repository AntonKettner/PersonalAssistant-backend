import { type Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { canonicalizePath, isExactWithin } from "@pa/shared/paths";
import { z } from "zod";
import { applyWishEdit } from "../automations/wishesEdit";
import { parseWishes, type WishesModel } from "../automations/wishesMarkdown";
import { fencedLines, parseTodoLines, splitLinesPreservingEndings, type ParsedTask } from "../todos/parser";
import { editableText, readTodos, type TodosFile } from "../todos/todos";
import { applyTodoEdit } from "../todos/todosEdit";
import {
  getIndexedItem,
  getStoredEventById,
  indexLogEvents,
  syncProjectLogToIndex,
} from "./activityIndex";
import {
  ActivityEventSchema,
  FieldChangeSchema,
  appendLogEvents,
  normalizeQuote,
  sourceIdOf,
  type ActivityEvent,
  type LogItem,
  type SourceRef,
  type StoredEvent,
} from "./activityLog";
import { sameRoot } from "./catalog";
import {
  backupToPaHistory,
  classifyListWrite,
  ensurePersonalAssistantDir,
  inspectPathSegments,
  type EffectiveMap,
  type ListWriteDecision,
} from "./fileMap";
import { parseTrailingMarker } from "./markers";
import { type ProjectLocks } from "./projectLock";
import { type ProjectRegistry } from "./registry";
import {
  assertGitIgnored,
  atomicTempName,
  atomicWrite,
  ensureDirGitIgnored,
  PathSafetyError,
  readText,
  resolveSafePath,
} from "./safety";
import { workChanges } from "./workChanges";
import { safeRemoveTodoLines } from "./writer";

export const PipelineItemKindSchema = z.enum([
  "todo.add",
  "todo.done",
  "wish.add",
  "wish.status",
  "wish.detail",
  "progress.add",
]);
export type PipelineItemKind = z.infer<typeof PipelineItemKindSchema>;

export const UndoRefusalReasonSchema = z.enum([
  "already_undone",
  "not_applied",
  "changed_by_user",
  "changed_by_later_entry",
  "file_readonly",
  "file_missing",
  "ambiguous_id",
  "has_children",
  "no_previous_status",
  "editor_open",
  "write_failed",
  "not_found",
]);
export type UndoRefusalReason = z.infer<typeof UndoRefusalReasonSchema>;

export const ActivityEntrySchema = z.object({
  storedEventId: z.string(),
  itemId: z.string(),
  kind: PipelineItemKindSchema.or(z.enum(["todo.set", "todo.delete", "todo.meta", "wish.set", "wish.delete", "wish.meta"])),
  changes: z.array(FieldChangeSchema).optional(),
  savedAt: z.string().optional(),
  file: z.string(),
  text: z.string(),
  status: z.string().nullable(),
  fromStatus: z.string().nullable(),
  quote: z.string().nullable(),
  outcome: z.enum(["applied", "skipped", "pending", "undone"]),
  reason: z.string().nullable(),
  canUndo: z.boolean(),
  undoRefusalReason: UndoRefusalReasonSchema.nullable(),
});
export type ActivityEntry = z.infer<typeof ActivityEntrySchema>;

export const ActivityGroupSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  projectName: z.string(),
  projectRoot: z.string(),
  source: z.object({
    kind: z.enum(["meeting", "thread", "manual", "agent", "ai"]),
    id: z.string(),
    noteId: z.number().int().optional(),
    title: z.string().nullable(),
    link: z.string().nullable(),
    occurredAt: z.string(),
  }),
  ts: z.string(),
  items: z.array(ActivityEntrySchema),
});
export type ActivityGroup = z.infer<typeof ActivityGroupSchema>;

export const ActivityResponseSchema = z.object({
  version: z.literal(1),
  observedAt: z.string(),
  groups: z.array(ActivityGroupSchema),
  hasMore: z.boolean(),
  nextCursor: z.string().nullable(),
  /** First page only: every group the list holds, and per project their count and newest `occurredAt`. */
  total: z.number().int().nonnegative().optional(),
  byProject: z.record(z.string(), z.object({ count: z.number().int().positive(), latest: z.string() })).optional(),
});
export type ActivityResponse = z.infer<typeof ActivityResponseSchema>;

export const DEFAULT_ACTIVITY_LIMIT = 30;
export const MAX_ACTIVITY_LIMIT = 200;

export class ActivityCursorError extends Error {
  constructor(message = "Invalid activity cursor") {
    super(message);
  }
}

export type ActivityCursor = {
  occurredAt: string;
  ts: string;
  eventId: string;
  projectId?: string;
};

const CursorPayloadSchema = z.object({
  o: z.string().min(1),
  t: z.string().min(1),
  e: z.string().min(1),
  p: z.string().min(1).optional(),
});

export function encodeActivityCursor(cursor: ActivityCursor): string {
  const payload = cursor.projectId
    ? { o: cursor.occurredAt, t: cursor.ts, e: cursor.eventId, p: cursor.projectId }
    : { o: cursor.occurredAt, t: cursor.ts, e: cursor.eventId };
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

export function decodeActivityCursor(raw: string): ActivityCursor | null {
  if (!raw || raw.length > 512) return null;
  try {
    const parsed = CursorPayloadSchema.safeParse(JSON.parse(Buffer.from(raw, "base64url").toString("utf8")));
    if (!parsed.success) return null;
    return {
      occurredAt: parsed.data.o,
      ts: parsed.data.t,
      eventId: parsed.data.e,
      ...(parsed.data.p ? { projectId: parsed.data.p } : {}),
    };
  } catch {
    return null;
  }
}

export type ListActivityParams = {
  projectId?: string;
  projectIds?: readonly string[];
  projectRoot?: string;
  projectRoots?: readonly string[];
  includeSubprojects?: boolean;
  limit?: number;
  cursor?: string;
  before?: string;
};

export const ActivityUndoRequestSchema = z.object({
  projectId: z.string().min(1),
  storedEventId: z.string().min(1),
  itemId: z.string().min(1).optional(),
  itemKind: PipelineItemKindSchema.optional(),
  itemText: z.string().optional(),
});
export type ActivityUndoRequest = z.infer<typeof ActivityUndoRequestSchema>;

export const ActivityUndoResponseSchema = z.object({
  ok: z.boolean(),
  undone: z.array(z.string()),
  refused: z.array(
    z.object({
      itemId: z.string(),
      kind: PipelineItemKindSchema.optional(),
      reason: UndoRefusalReasonSchema,
    }),
  ),
  error: UndoRefusalReasonSchema.optional(),
});
export type ActivityUndoResponse = z.infer<typeof ActivityUndoResponseSchema>;

export type ActivityApiOptions = {
  wishAliases?: (projectId: string) => ReadonlyMap<string, string>;
  db: Database;
  registry: ProjectRegistry;
  locks: ProjectLocks;
  allowedRoots: () => readonly string[];
  homeDir?: string;
  hasOpenEditor?: (projectRoot: string) => boolean;
  meetingTitle?: (noteId: number) => string | null;
  now?: () => number;
};

type PipelineItem = Extract<LogItem, { kind: PipelineItemKind }>;

type SettlementRow = {
  payload_json?: string;
  rowid: number;
  project_id?: string;
  stored_event_id?: string | null;
  event_id: string;
  ts: string;
  type: string;
  item_id: string | null;
  item_kind: string | null;
  text: string | null;
  reason: string | null;
};

// Both the feed and Undo must ignore only proven note-only edits when restoring a wish status.
const noteOnly = `(a.source_kind = 'app' AND a.item_kind = 'wish.set'
  AND json_array_length(a.payload_json, '$.changes') > 0
  AND NOT EXISTS (SELECT 1 FROM json_each(a.payload_json, '$.changes') c
    WHERE json_extract(c.value, '$.field') IS NOT 'note'))`;

type ActiveAppliedRow = {
  note_only: number | null;
  item_id: string;
  stored_event_id: string | null;
  source_kind: string;
  ts: string;
  rowid: number;
};

type CachedTodoFile = {
  file: TodosFile | null;
  editable: boolean;
  parsed: ReturnType<typeof parseTodoLines> | null;
  tasksById: Map<string, ParsedTask[]>;
};

type CachedWishFile = {
  text: string | null;
  model: WishesModel | null;
  wishesById: Map<string, WishesModel["sections"][number]["wishes"]>;
  rawIdCounts: Map<string, number>;
  lines: string[];
};

type CachedTimelineFile = {
  text: string | null;
  lines: string[];
};

type EligibilityCache = {
  mappedEntries: Map<string, ReturnType<typeof resolveMappedEntry>>;
  todoFiles: Map<string, CachedTodoFile>;
  wishFiles: Map<string, CachedWishFile>;
  timelineFiles: Map<string, CachedTimelineFile>;
  activeAppliedByProject: Map<string, Map<string, ActiveAppliedRow[]>>;
};

const isPipelineItem = (item: LogItem): item is PipelineItem =>
  item.kind === "todo.add" ||
  item.kind === "todo.done" ||
  item.kind === "wish.add" ||
  item.kind === "wish.status" ||
  item.kind === "wish.detail" ||
  item.kind === "progress.add";

const normalizeSpace = (text: string): string => text.replace(/\s+/g, " ").trim();

const stripSourceLink = (textMd: string): string =>
  textMd.replace(/\s*\(\[[^\]]*\]\(<(?:pa-meeting:\/\/\d+|https?:\/\/[^>]+|t3-thread:\/\/[^>]+)>\)\)\s*$/, "").trim();

function settlementKey(itemId: string, itemKind: string, detailText?: string | null): string {
  if (itemKind === "wish.detail" && detailText) {
    return `${itemId}\0${itemKind}\0${normalizeSpace(detailText)}`;
  }
  return `${itemId}\0${itemKind}`;
}

function lookupSettlement(map: ReadonlyMap<string, SettlementRow>, item: PipelineItem): SettlementRow | undefined {
  if (item.kind === "wish.detail") {
    const exact = map.get(settlementKey(item.id, item.kind, item.text));
    if (exact) return exact;
  }
  return map.get(settlementKey(item.id, item.kind)) ?? map.get(item.id);
}

function indexSettlementRows(rows: readonly SettlementRow[]) {
  const applied = new Map<string, SettlementRow>();
  const skipped = new Map<string, SettlementRow>();
  const undone = new Map<string, SettlementRow>();
  for (const row of rows) {
    if (!row.item_id) continue;
    const bucket = row.type === "applied" ? applied : row.type === "skipped" ? skipped : row.type === "undone" ? undone : null;
    if (!bucket) continue;
    if (row.item_kind) {
      bucket.set(settlementKey(row.item_id, row.item_kind, row.text), row);
      if (row.item_kind === "wish.detail" && !row.text) {
        bucket.set(settlementKey(row.item_id, row.item_kind), row);
      }
    } else {
      bucket.set(row.item_id, row);
    }
  }
  return { applied, skipped, undone };
}

function resolveMappedEntry(
  registry: ProjectRegistry,
  projectId: string,
  map: EffectiveMap,
  fileRel: string,
): { decision: ListWriteDecision; kind: "todo" | "wish" | "timeline" } | null {
  const isAllowed = (rel: string) => registry.isFileWriteAllowed(projectId, rel);
  if (map.wishes.path === fileRel) {
    return { decision: classifyListWrite(map.wishes, isAllowed), kind: "wish" };
  }
  if (map.timeline.path === fileRel) {
    return { decision: classifyListWrite(map.timeline, isAllowed), kind: "timeline" };
  }
  const todoEntry =
    map.todos.find((entry) => entry.path === fileRel) ??
    (map.todo_target.path === fileRel ? map.todo_target : null);
  if (todoEntry) {
    return { decision: classifyListWrite(todoEntry, isAllowed), kind: "todo" };
  }
  return null;
}

function savedChanges(row?: SettlementRow) {
  if (!row?.payload_json) return;
  try {
    return FieldChangeSchema.array().safeParse(JSON.parse(row.payload_json).changes).data;
  } catch {
    return undefined;
  }
}

function previousTodoStatus(row: SettlementRow | undefined, from?: boolean) {
  const prior = savedChanges(row)?.find(change => change.field === "status")?.before;
  return prior === "partly" || prior === "parked" || prior === "open" ? prior : from ? "done" : "open";
}

function itemDisplayText(
  db: Database,
  projectId: string,
  item: PipelineItem,
  appliedRow: SettlementRow | undefined,
  indexedTexts?: ReadonlyMap<string, string>,
): string {
  if (item.kind === "progress.add") return `${item.date} — ${item.event}`;
  if (item.kind === "todo.add" || item.kind === "wish.add" || item.kind === "wish.detail") {
    return item.text;
  }
  const lookupIndexed = () =>
    indexedTexts ? indexedTexts.get(`${projectId}\0${item.id}`) : getIndexedItem(db, projectId, item.id)?.text;
  if (item.kind === "todo.done") {
    if (item.text) return item.text;
    if (appliedRow?.text) return appliedRow.text;
    return lookupIndexed() || item.id;
  }
  return lookupIndexed() || appliedRow?.text || item.id;
}

function indentColumns(rawLine: string): number {
  let col = 0;
  for (const ch of rawLine) {
    if (ch === " ") col += 1;
    else if (ch === "\t") col += 4 - (col % 4);
    else break;
  }
  return col;
}

// Counts all raw trailing PA marker IDs across non-fenced lines in one pass (parseWishes deduplicates IDs).
function countAllRawWishMarkerIds(content: string): Map<string, number> {
  const lines = splitLinesPreservingEndings(content);
  const fenced = fencedLines(lines, "Wishes file");
  const counts = new Map<string, number>();
  for (let i = 0; i < lines.length; i++) {
    if (fenced.has(i)) continue;
    const raw = (lines[i] ?? "").replace(/^\uFEFF/, "").replace(/\r?\n$/, "");
    const parsed = parseTrailingMarker(raw);
    const id = parsed.marker?.id;
    if (id) counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  return counts;
}

function findDetailLineMatches(
  lines: readonly string[],
  wishLine: number,
  detailText: string,
): { indexes: number[]; hasChildrenAt: (idx: number) => boolean } {
  const normalizedTarget = normalizeSpace(detailText);
  const wishRaw = (lines[wishLine - 1] ?? "").replace(/^\uFEFF/, "").replace(/\r?\n$/, "");
  const wishIndent = indentColumns(wishRaw);
  const blockEnd = (() => {
    let i = wishLine;
    while (i < lines.length) {
      const raw = (lines[i] ?? "").replace(/\r?\n$/, "");
      if (raw.trim().length > 0 && indentColumns(raw) <= wishIndent) break;
      i++;
    }
    return i;
  })();

  const indexes: number[] = [];
  for (let i = wishLine; i < blockEnd; i++) {
    const raw = (lines[i] ?? "").replace(/\r?\n$/, "");
    const subMatch = /^\s+[-*+]\s+(.*)$/.exec(raw);
    if (subMatch && normalizeSpace(subMatch[1]!) === normalizedTarget) {
      indexes.push(i);
    }
  }

  const hasChildrenAt = (idx: number): boolean => {
    const detailIndent = indentColumns((lines[idx] ?? "").replace(/\r?\n$/, ""));
    for (let j = idx + 1; j < blockEnd; j++) {
      const raw = (lines[j] ?? "").replace(/\r?\n$/, "");
      if (!raw.trim()) continue;
      return indentColumns(raw) > detailIndent;
    }
    return false;
  };

  return { indexes, hasChildrenAt };
}

function hasSurvivingChildrenForTask(lines: readonly string[], task: { line: number; endLine: number }): boolean {
  for (let lineNum = task.line + 1; lineNum <= task.endLine; lineNum++) {
    if ((lines[lineNum - 1] ?? "").trim().length > 0) return true;
  }
  return false;
}

// Finds the non-fenced <!-- pa:note:<sourceId> --> .. <!-- /pa:note:<sourceId> --> block range.
function findTimelineBlockRange(lines: readonly string[], source: SourceRef): { openIdx: number; closeIdx: number } | null {
  const fenced = fencedLines(lines, "Timeline file");
  const sid = sourceIdOf(source);
  const openMarker = `<!-- pa:note:${sid} -->`;
  const closeMarker = `<!-- /pa:note:${sid} -->`;
  let openIdx = -1;
  for (let i = 0; i < lines.length; i++) {
    if (fenced.has(i)) continue;
    const trimmed = (lines[i] ?? "").trim();
    if (openIdx < 0 && trimmed === openMarker) {
      openIdx = i;
    } else if (openIdx >= 0 && trimmed === closeMarker) {
      return { openIdx, closeIdx: i };
    }
  }
  return null;
}

function findTimelineLineMatchesInBlock(
  lines: readonly string[],
  source: SourceRef,
  expectedLine: string,
): number[] {
  const range = findTimelineBlockRange(lines, source);
  if (!range) return [];
  const target = normalizeSpace(expectedLine);
  const matches: number[] = [];
  for (let i = range.openIdx + 1; i < range.closeIdx; i++) {
    const raw = (lines[i] ?? "").replace(/\r?\n$/, "");
    if (normalizeSpace(raw) === target) matches.push(i);
  }
  return matches;
}

function removeTimelineLine(content: string, lineIdx: number, source: SourceRef): string {
  const lines = splitLinesPreservingEndings(content);
  lines.splice(lineIdx, 1);
  // If an empty pa:note block remains for this source, remove its empty open/close markers too.
  const range = findTimelineBlockRange(lines, source);
  if (range) {
    const inner = lines.slice(range.openIdx + 1, range.closeIdx);
    if (inner.every((l) => !l.trim())) {
      lines.splice(range.openIdx, range.closeIdx - range.openIdx + 1);
    }
  }
  return lines.join("");
}

export function createActivityApi(options: ActivityApiOptions) {
  const { db, registry, locks, homeDir } = options;
  const now = options.now ?? (() => Date.now());

  // Finds any later non-undone applied event on itemId from a DIFFERENT stored event (undone later events no longer block earlier undos).
  function findLaterAppliedEvent(
    projectId: string,
    storedEventId: string,
    itemId: string,
    appliedRow: SettlementRow,
    restoringStatus: boolean,
  ): { source_kind: string } | null {
    return db
      .query<{ source_kind: string }, [string, string, string, string, string, number]>(
        `SELECT a.source_kind FROM activity_events a
         WHERE a.project_id = ? AND a.item_id = ? AND a.type = 'applied' AND a.item_kind NOT IN ('wish.meta', 'todo.meta')
           ${restoringStatus ? `AND (${noteOnly}) IS NOT TRUE` : ""}
           AND (a.stored_event_id IS NULL OR a.stored_event_id != ?)
           AND (a.ts > ? OR (a.ts = ? AND a.rowid > ?))
           AND NOT EXISTS (
             SELECT 1 FROM activity_events u
             WHERE u.project_id = a.project_id AND u.type = 'undone'
               AND u.stored_event_id = a.stored_event_id AND u.item_id = a.item_id
               AND (u.item_kind IS NULL OR u.item_kind = a.item_kind)
               AND (a.item_kind != 'wish.detail' OR u.text IS NULL OR u.text = a.text)
           )
         ORDER BY a.ts ASC, a.rowid ASC LIMIT 1`,
      )
      .get(projectId, itemId, storedEventId, appliedRow.ts, appliedRow.ts, appliedRow.rowid);
  }

  type WritableDecision = Extract<ListWriteDecision, { writable: true }>;

  type EligibilityResult =
    | { ok: true; decision: WritableDecision; fileContent: string }
    | { ok: false; reason: UndoRefusalReason };

  function getCachedTodoFile(absPath: string, cache?: EligibilityCache): CachedTodoFile {
    const existing = cache?.todoFiles.get(absPath);
    if (existing) return existing;
    const file = readTodos(absPath) ?? null;
    let editable = false;
    let parsed: ReturnType<typeof parseTodoLines> | null = null;
    const tasksById = new Map<string, ParsedTask[]>();
    if (file) {
      editable = editableText(file.text);
      if (editable) {
        try {
          parsed = parseTodoLines(file.text, "Todos file");
          for (const task of parsed.tasks) {
            const id = task.marker?.id;
            if (!id) continue;
            const list = tasksById.get(id) ?? [];
            list.push(task);
            tasksById.set(id, list);
          }
        } catch {
          parsed = null;
        }
      }
    }
    const entry: CachedTodoFile = { file, editable, parsed, tasksById };
    cache?.todoFiles.set(absPath, entry);
    return entry;
  }

  function getCachedWishFile(absPath: string, cache?: EligibilityCache): CachedWishFile {
    const existing = cache?.wishFiles.get(absPath);
    if (existing) return existing;
    const text = readText(absPath) ?? null;
    let model: WishesModel | null = null;
    const wishesById = new Map<string, WishesModel["sections"][number]["wishes"]>();
    let rawIdCounts = new Map<string, number>();
    let lines: string[] = [];
    if (text !== null) {
      lines = splitLinesPreservingEndings(text);
      rawIdCounts = countAllRawWishMarkerIds(text);
      model = parseWishes(text);
      for (const section of model.sections) {
        for (const wish of section.wishes) {
          const list = wishesById.get(wish.id) ?? [];
          list.push(wish);
          wishesById.set(wish.id, list);
        }
      }
    }
    const entry: CachedWishFile = { text, model, wishesById, rawIdCounts, lines };
    cache?.wishFiles.set(absPath, entry);
    return entry;
  }

  function getCachedTimelineFile(absPath: string, cache?: EligibilityCache): CachedTimelineFile {
    const existing = cache?.timelineFiles.get(absPath);
    if (existing) return existing;
    const text = readText(absPath) ?? null;
    const lines = text !== null ? splitLinesPreservingEndings(text) : [];
    const entry: CachedTimelineFile = { text, lines };
    cache?.timelineFiles.set(absPath, entry);
    return entry;
  }

  function findLaterAppliedCached(
    projectId: string,
    storedEventId: string,
    itemId: string,
    appliedRow: SettlementRow,
    restoringStatus: boolean,
    cache?: EligibilityCache,
  ): { source_kind: string } | null {
    const byItem = cache?.activeAppliedByProject.get(projectId);
    if (!byItem) return findLaterAppliedEvent(projectId, storedEventId, itemId, appliedRow, restoringStatus);
    const rows = byItem.get(itemId);
    if (!rows || rows.length === 0) return null;
    for (const row of rows) {
      if (restoringStatus && row.note_only) continue;
      if (row.stored_event_id !== null && row.stored_event_id === storedEventId) continue;
      if (row.ts > appliedRow.ts || (row.ts === appliedRow.ts && row.rowid > appliedRow.rowid)) {
        return { source_kind: row.source_kind };
      }
    }
    return null;
  }

  function checkEligibility(
    projectId: string,
    storedEventId: string,
    map: EffectiveMap | null,
    source: SourceRef,
    item: PipelineItem,
    appliedRow: SettlementRow | undefined,
    undoneRow: SettlementRow | undefined,
    cache?: EligibilityCache,
  ): EligibilityResult {
    if (undoneRow) return { ok: false, reason: "already_undone" };
    if (!appliedRow) return { ok: false, reason: "not_applied" };

    const later = findLaterAppliedCached(projectId, storedEventId, item.id, appliedRow, item.kind === "wish.status", cache);
    if (later) {
      return {
        ok: false,
        reason: later.source_kind === "app" ? "changed_by_user" : "changed_by_later_entry",
      };
    }

    if (!map || map.configError) return { ok: false, reason: "file_readonly" };
    const mapCacheKey = `${projectId}\0${item.file}`;
    let resolved: ReturnType<typeof resolveMappedEntry>;
    if (cache?.mappedEntries.has(mapCacheKey)) {
      resolved = cache.mappedEntries.get(mapCacheKey) ?? null;
    } else {
      resolved = resolveMappedEntry(registry, projectId, map, item.file);
      cache?.mappedEntries.set(mapCacheKey, resolved);
    }
    if (!resolved || !resolved.decision.writable || !resolved.decision.absPath) {
      return { ok: false, reason: "file_readonly" };
    }
    const absPath = resolved.decision.absPath;
    if (!existsSync(absPath)) return { ok: false, reason: "file_missing" };

    if (item.kind === "todo.add" || item.kind === "todo.done") {
      if (item.kind === "todo.done" && item.from === true) {
        return { ok: false, reason: "no_previous_status" };
      }
      const cached = getCachedTodoFile(absPath, cache);
      if (!cached.file) return { ok: false, reason: "file_missing" };
      if (!cached.editable || !cached.parsed) return { ok: false, reason: "file_readonly" };
      const matches = cached.tasksById.get(item.id) ?? [];
      if (matches.length === 0) return { ok: false, reason: "changed_by_user" };
      if (matches.length > 1) return { ok: false, reason: "ambiguous_id" };
      const task = matches[0]!;
      if (item.kind === "todo.add") {
        const expectedText = appliedRow.text ?? item.text;
        const expectedStatus = item.status ?? "open";
        const noteId = item.noteId ?? (source.kind === "meeting" ? source.noteId : undefined);
        if (task.status !== expectedStatus || task.text !== expectedText || (noteId !== undefined && task.marker?.noteId !== noteId)) {
          return { ok: false, reason: "changed_by_user" };
        }
        if (hasSurvivingChildrenForTask(cached.parsed.lines, task)) return { ok: false, reason: "has_children" };
      } else {
        if (!task.done) return { ok: false, reason: "changed_by_user" };
      }
      return { ok: true, decision: resolved.decision, fileContent: cached.file.text };
    }

    if (item.kind === "wish.add" || item.kind === "wish.status" || item.kind === "wish.detail") {
      const cached = getCachedWishFile(absPath, cache);
      if (cached.text === null || !cached.model) return { ok: false, reason: "file_missing" };
      const rawIdCount = cached.rawIdCounts.get(item.id) ?? 0;
      if (rawIdCount > 1) return { ok: false, reason: "ambiguous_id" };
      const wishes = cached.wishesById.get(item.id) ?? [];
      if (wishes.length === 0) return { ok: false, reason: "changed_by_user" };
      if (wishes.length > 1) return { ok: false, reason: "ambiguous_id" };
      const wish = wishes[0]!;
      if (item.kind === "wish.add") {
        const expectedStatus = item.status === "reopened" ? "open" : (item.status ?? "open");
        const expectedText = normalizeSpace(stripSourceLink(appliedRow.text ?? item.text));
        if (
          wish.status !== expectedStatus ||
          normalizeSpace(stripSourceLink(wish.textMd)) !== expectedText ||
          Boolean(wish.detailMd || wish.note)
        ) {
          return { ok: false, reason: "changed_by_user" };
        }
      } else if (item.kind === "wish.status") {
        if (!item.from) return { ok: false, reason: "no_previous_status" };
        const expectedStatus = item.status === "reopened" ? "open" : item.status;
        if (wish.status !== expectedStatus) return { ok: false, reason: "changed_by_user" };
      } else {
        const { indexes, hasChildrenAt } = findDetailLineMatches(cached.lines, wish.line, item.text);
        if (indexes.length === 0) return { ok: false, reason: "changed_by_user" };
        if (indexes.length > 1) return { ok: false, reason: "ambiguous_id" };
        if (hasChildrenAt(indexes[0]!)) return { ok: false, reason: "has_children" };
      }
      return { ok: true, decision: resolved.decision, fileContent: cached.text };
    }

    // progress.add: match strictly inside this source's pa:note block.
    const cached = getCachedTimelineFile(absPath, cache);
    if (cached.text === null) return { ok: false, reason: "file_missing" };
    const expectedLine = `- ${item.date} — ${item.event}`;
    const matches = findTimelineLineMatchesInBlock(cached.lines, source, expectedLine);
    if (matches.length === 0) return { ok: false, reason: "changed_by_user" };
    if (matches.length > 1) return { ok: false, reason: "ambiguous_id" };
    return { ok: true, decision: resolved.decision, fileContent: cached.text };
  }

  // Resolves multi-project filters by IDs and normalized roots, expanding parents to include sub-projects by default.
  function resolveFilteredProjects(params?: ListActivityParams) {
    const allEntries = registry.list();
    const rawIds = [
      ...(params?.projectId ? [params.projectId] : []),
      ...(params?.projectIds ?? []),
    ].map((id) => id.trim()).filter(Boolean);
    const rawRoots = [
      ...(params?.projectRoot ? [params.projectRoot] : []),
      ...(params?.projectRoots ?? []),
    ].map((root) => root.trim()).filter(Boolean);
    const hasFilter = rawIds.length > 0 || rawRoots.length > 0;
    if (!hasFilter) return { entries: allEntries, filtered: false };

    const includeSubprojects = params?.includeSubprojects !== false;
    const matchedIds = new Set<string>();
    const idSet = new Set(rawIds);
    const normalizedRoots = rawRoots.map((root) => canonicalizePath(root, homeDir));

    const entryCanonicals = allEntries.map((entry) => ({ entry, canonical: canonicalizePath(entry.root, homeDir) }));
    for (const { entry } of entryCanonicals) {
      if (idSet.has(entry.id)) matchedIds.add(entry.id);
    }
    // Match exact registered roots first so detached children (`parentOverride = ""`) stay excluded; fall back to path containment only for unmatched directories.
    for (const filterRoot of normalizedRoots) {
      let matchedExact = false;
      for (const { entry, canonical } of entryCanonicals) {
        if (sameRoot(entry.root, filterRoot) || sameRoot(canonical, filterRoot)) {
          matchedIds.add(entry.id);
          matchedExact = true;
        }
      }
      if (!matchedExact && includeSubprojects) {
        for (const { entry, canonical } of entryCanonicals) {
          if (isExactWithin(canonical, filterRoot)) matchedIds.add(entry.id);
        }
      }
    }

    if (includeSubprojects && matchedIds.size > 0) {
      const childrenByParent = new Map<string, string[]>();
      for (const entry of allEntries) {
        if (!entry.parent) continue;
        const list = childrenByParent.get(entry.parent) ?? [];
        list.push(entry.id);
        childrenByParent.set(entry.parent, list);
      }
      const queue = [...matchedIds];
      while (queue.length > 0) {
        const current = queue.shift()!;
        for (const childId of childrenByParent.get(current) ?? []) {
          if (!matchedIds.has(childId)) {
            matchedIds.add(childId);
            queue.push(childId);
          }
        }
      }
    }

    return { entries: allEntries.filter((entry) => matchedIds.has(entry.id)), filtered: true };
  }

  function appActor(session?: string | null) {
    return session?.startsWith("pa-agent-") ? "agent" : session?.startsWith("pa-ai-") ? "ai" : "manual";
  }

  function itemHistory(root: string, kind: "wish" | "todo", itemId: string, includeSubprojects = true) {
    const { entries } = resolveFilteredProjects({ projectRoot: root, includeSubprojects: false });
    if (entries.length !== 1 || !root.trim()) return [];
    const project = entries[0]!;
    const projects = kind === "wish" && includeSubprojects ? resolveFilteredProjects({ projectId: project.id }).entries : entries;
    for (const entry of projects) {
      syncProjectLogToIndex(db, entry.id, canonicalizePath(entry.root, homeDir), options.allowedRoots(), homeDir, now());
    }
    const linkedIds = [itemId];
    if (kind === "wish") {
      for (const [alias, survivor] of options.wishAliases?.(project.id) ?? []) {
        if (survivor === itemId) linkedIds.push(alias);
      }
    }
    const related = kind === "wish" ? `OR (project_id IN (${projects.map(() => "?").join(",")})
      AND json_type(payload_json, '$.relatedWishIds') = 'array'
      AND EXISTS (SELECT 1 FROM json_each(payload_json, '$.relatedWishIds') WHERE value IN (SELECT value FROM json_each(?))))` : "";
    const rows = db.query<{ payload_json: string; project_id: string }, string[]>(`
      SELECT project_id, payload_json FROM activity_events
      WHERE migrated = 0 AND type IN ('applied', 'undone')
        AND ((project_id = ? AND item_id IN (SELECT value FROM json_each(?)) AND (item_kind GLOB ? OR item_kind = ?)) ${related})
      ORDER BY ts DESC, rowid DESC
    `).all(project.id, JSON.stringify(linkedIds), kind + ".*", kind, ...(related ? [...projects.map(p => p.id), JSON.stringify(linkedIds)] : []));
    return rows.flatMap(row => {
      const parsed = ActivityEventSchema.safeParse(JSON.parse(row.payload_json));
      if (!parsed.success) return [];
      const event = parsed.data;
      if (event.type !== "applied" && event.type !== "undone") return [];
      const src = event.source;
      const undo = event.type === "undone" && event.reason === "user_undo";
      const linked = row.project_id !== project.id || (kind === "wish" &&
        (event.type === "applied" ? event.kind : event.itemKind)?.startsWith("todo"));
      return [{
        id: event.eventId, itemId: linked ? itemId : event.itemId, ts: event.ts,
        kind: linked ? "wish.links" : event.type === "applied" ? event.kind : undo || !event.reason ? "undo" : kind + ".delete",
        text: event.text ?? null, status: event.type === "applied" ? event.status ?? null : event.restoredStatus ?? null,
        source: src.kind, actor: undo ? "manual" : src.kind === "app" ? appActor(src.session) : src.kind,
        title: src.kind === "thread" || src.kind === "meeting" ? src.title ?? null : null,
        link: src.kind === "thread" ? src.link : src.kind === "meeting" ? `pa-meeting://${src.noteId}` : undefined,
        sourceId: src.kind === "thread" || src.kind === "meeting" ? sourceIdOf(src) : undefined,
        ...(linked ? { relatedTodoId: event.itemId } : {}),
        changes: linked ? event.changes?.filter(c => c.field === "links" || c.field === "coverage") : event.changes,
      }];
    });
  }

  function listActivity(params?: ListActivityParams): ActivityResponse {
    const rawLimit = params?.limit ?? DEFAULT_ACTIVITY_LIMIT;
    const limit = Number.isFinite(rawLimit)
      ? Math.min(Math.max(Math.trunc(rawLimit), 1), MAX_ACTIVITY_LIMIT)
      : DEFAULT_ACTIVITY_LIMIT;
    const rawCursor = params?.cursor ?? params?.before;
    const initialCursor = rawCursor ? decodeActivityCursor(rawCursor) : null;
    if (rawCursor && !initialCursor) {
      throw new ActivityCursorError("Invalid activity cursor");
    }

    const observedAt = new Date(now()).toISOString();
    const { entries, filtered } = resolveFilteredProjects(params);
    if (entries.length === 0) {
      return { version: 1, observedAt, groups: [], hasMore: false, nextCursor: null, ...(initialCursor ? {} : { total: 0, byProject: {} }) };
    }

    const allowedRoots = options.allowedRoots();
    const projectById = new Map(entries.map((entry) => [entry.id, entry]));
    const syncNow = now();
    for (const entry of entries) {
      const canonicalRoot = canonicalizePath(entry.root, homeDir);
      try {
        syncProjectLogToIndex(db, entry.id, canonicalRoot, allowedRoots, homeDir, syncNow);
      } catch {
        // Ignore unreadable log directories during list.
      }
    }
    const filterProjectIds = filtered ? entries.map((entry) => entry.id) : null;
    type StoredCandidate = {
      projectId: string;
      occurredAt: string;
      ts: string;
      eventId: string;
      stored: StoredEvent | null;
      manual?: ActivityGroup;
      pipelineItems: PipelineItem[];
    };
    type ActivityRow = { project_id: string; event_id: string; ts: string; occurred_at: string | null; payload_json: string };
    // The list group a row makes, if any; the total counts rows the same way.
    const candidateOf = (row: ActivityRow): StoredCandidate | null => {
      const project = projectById.get(row.project_id);
      if (!project) return null;
      const occurredAt = row.occurred_at || row.ts;
      let event: z.infer<typeof ActivityEventSchema>;
      try {
        const parsed = ActivityEventSchema.safeParse(JSON.parse(row.payload_json));
        if (!parsed.success) return null;
        event = parsed.data;
      } catch {
        return null;
      }
      if ((event.type === "applied" || event.type === "undone") && event.source.kind === "app") {
        const kind = ActivityEntrySchema.shape.kind.safeParse(event.type === "applied" ? event.kind :
          event.itemKind === "wish" ? "wish.delete" : event.itemKind === "todo" ? "todo.delete" : undefined);
        if (!kind.success) return null;
        const actor = appActor(event.source.session);
        const manual: ActivityGroup = {
          id: event.eventId, projectId: project.id, projectRoot: project.root, projectName: project.name, ts: event.ts,
          source: { kind: actor, id: actor, occurredAt: event.ts, title: null, link: null },
          items: [{
            storedEventId: event.eventId, itemId: event.itemId, file: event.file ?? "", kind: kind.data,
            text: event.text ?? event.itemId, changes: event.changes, savedAt: event.ts,
            status: event.type === "applied" ? event.status ?? null : null,
            fromStatus: event.changes?.find(c => c.field === "status")?.before ?? null,
            outcome: "applied", quote: null, reason: null, canUndo: false, undoRefusalReason: null,
          }],
        };
        return { projectId: project.id, occurredAt, ts: event.ts, eventId: event.eventId, stored: null, pipelineItems: [], manual };
      }
      if (event.type !== "stored") return null;
      if (event.source.kind !== "meeting" && event.source.kind !== "thread") return null;
      const pipelineItems = event.items.filter(isPipelineItem);
      if (pipelineItems.length === 0) return null;
      return { projectId: row.project_id, occurredAt, ts: row.ts, eventId: row.event_id, stored: event, pipelineItems };
    };

    const scope: string[] = ["migrated = 0", `((type = 'stored' AND source_kind IN ('meeting', 'thread'))
      OR (source_kind = 'app' AND type IN ('applied', 'undone')))`];
    const scopeBindings: string[] = [];
    if (filterProjectIds) {
      scope.push(`project_id IN (${filterProjectIds.map(() => "?").join(", ")})`);
      scopeBindings.push(...filterProjectIds);
    }
    const ORDER = "ORDER BY occurred_at DESC, ts DESC, event_id DESC, project_id DESC";
    const COLUMNS = "project_id, event_id, ts, occurred_at, payload_json";

    const validCandidates: StoredCandidate[] = [];
    let sqlCursor: ActivityCursor | null = initialCursor;
    const batchSize = limit + 1;

    while (validCandidates.length < limit + 1) {
      const clauses = [...scope];
      const bindings: (string | number)[] = [...scopeBindings];
      if (sqlCursor) {
        if (sqlCursor.projectId) {
          clauses.push("(occurred_at, ts, event_id, project_id) < (?, ?, ?, ?)");
          bindings.push(sqlCursor.occurredAt, sqlCursor.ts, sqlCursor.eventId, sqlCursor.projectId);
        } else {
          clauses.push("(occurred_at, ts, event_id) < (?, ?, ?)");
          bindings.push(sqlCursor.occurredAt, sqlCursor.ts, sqlCursor.eventId);
        }
      }
      bindings.push(batchSize);

      const storedRows = db
        .query<ActivityRow, (string | number)[]>(`SELECT ${COLUMNS} FROM activity_events WHERE ${clauses.join(" AND ")} ${ORDER} LIMIT ?`)
        .all(...bindings);

      if (storedRows.length === 0) break;
      for (const row of storedRows) {
        sqlCursor = { occurredAt: row.occurred_at || row.ts, ts: row.ts, eventId: row.event_id, projectId: row.project_id };
        const candidate = candidateOf(row);
        if (candidate) validCandidates.push(candidate);
        if (validCandidates.length >= limit + 1) break;
      }
      if (storedRows.length < batchSize) break;
    }

    // The first page also says how many groups there are in all, and each project's count and newest.
    const counts = initialCursor ? {} : (() => {
      let total = 0;
      const byProject: Record<string, { count: number; latest: string }> = {};
      const rows = db.query<ActivityRow, string[]>(`SELECT ${COLUMNS} FROM activity_events WHERE ${scope.join(" AND ")} ${ORDER}`);
      for (const row of rows.iterate(...scopeBindings)) {
        const candidate = candidateOf(row);
        if (!candidate) continue;
        total++;
        (byProject[candidate.projectId] ??= { count: 0, latest: candidate.occurredAt }).count++;
      }
      return { total, byProject };
    })();

    const hasMore = validCandidates.length > limit;
    const pageCandidates = validCandidates.slice(0, limit);
    if (pageCandidates.length === 0) {
      return { version: 1, observedAt, groups: [], hasMore: false, nextCursor: null, ...counts };
    }

    // Batch-load effective maps, settlements, item display texts, and later applied events ONLY for projects on this page.
    const maps = new Map<string, EffectiveMap | null>();
    const storedIdsByProject = new Map<string, Set<string>>();
    const itemIdsByProject = new Map<string, Set<string>>();
    for (const candidate of pageCandidates) {
      if (candidate.manual) continue;
      if (!maps.has(candidate.projectId)) {
        maps.set(candidate.projectId, registry.effectiveMap(candidate.projectId) ?? null);
      }
      const sSet = storedIdsByProject.get(candidate.projectId) ?? new Set<string>();
      sSet.add(candidate.eventId);
      storedIdsByProject.set(candidate.projectId, sSet);
      const iSet = itemIdsByProject.get(candidate.projectId) ?? new Set<string>();
      for (const item of candidate.pipelineItems) iSet.add(item.id);
      itemIdsByProject.set(candidate.projectId, iSet);
    }

    const settlementsByKey = new Map<string, SettlementRow[]>();
    const indexedTexts = new Map<string, string>();
    const activeAppliedByProject = new Map<string, Map<string, ActiveAppliedRow[]>>();

    for (const [projectId, storedIdSet] of storedIdsByProject) {
      const storedIds = [...storedIdSet];
      const placeholders = storedIds.map(() => "?").join(", ");
      const rows = db
        .query<SettlementRow, string[]>(
          `SELECT rowid, project_id, stored_event_id, event_id, ts, type, item_id, item_kind, text, reason, payload_json
           FROM activity_events
           WHERE project_id = ? AND stored_event_id IN (${placeholders}) AND type IN ('applied', 'skipped', 'undone')
           ORDER BY rowid ASC`,
        )
        .all(projectId, ...storedIds);
      for (const row of rows) {
        if (!row.stored_event_id) continue;
        const key = `${projectId}\0${row.stored_event_id}`;
        const list = settlementsByKey.get(key) ?? [];
        list.push(row);
        settlementsByKey.set(key, list);
      }

      const itemIds = [...(itemIdsByProject.get(projectId) ?? [])];
      if (itemIds.length > 0) {
        const itemPlaceholders = itemIds.map(() => "?").join(", ");
        const idxRows = db
          .query<{ item_id: string; text: string }, string[]>(
            `SELECT item_id, text FROM item_index WHERE project_id = ? AND item_id IN (${itemPlaceholders})`,
          )
          .all(projectId, ...itemIds);
        for (const r of idxRows) {
          indexedTexts.set(`${projectId}\0${r.item_id}`, r.text);
        }

        const activeRows = db
          .query<ActiveAppliedRow, string[]>(
            `SELECT a.item_id, a.stored_event_id, a.source_kind, a.ts, a.rowid, ${noteOnly} AS note_only
             FROM activity_events a
             WHERE a.project_id = ? AND a.item_id IN (${itemPlaceholders}) AND a.type = 'applied' AND a.item_kind NOT IN ('wish.meta', 'todo.meta')
               AND NOT EXISTS (
                 SELECT 1 FROM activity_events u
                 WHERE u.project_id = a.project_id AND u.type = 'undone'
                   AND u.stored_event_id = a.stored_event_id AND u.item_id = a.item_id
                   AND (u.item_kind IS NULL OR u.item_kind = a.item_kind)
                   AND (a.item_kind != 'wish.detail' OR u.text IS NULL OR u.text = a.text)
               )
             ORDER BY a.ts ASC, a.rowid ASC`,
          )
          .all(projectId, ...itemIds);
        const byItem = new Map<string, ActiveAppliedRow[]>();
        for (const r of activeRows) {
          const list = byItem.get(r.item_id) ?? [];
          list.push(r);
          byItem.set(r.item_id, list);
        }
        activeAppliedByProject.set(projectId, byItem);
      }
    }

    const cache: EligibilityCache = {
      mappedEntries: new Map(),
      todoFiles: new Map(),
      wishFiles: new Map(),
      timelineFiles: new Map(),
      activeAppliedByProject,
    };

    const groups: ActivityGroup[] = [];
    for (const candidate of pageCandidates) {
      const project = projectById.get(candidate.projectId);
      if (!project) continue;
      const { stored, pipelineItems } = candidate;
      if (!stored) {
        if (candidate.manual) groups.push(candidate.manual);
        continue;
      }
      const settlements = settlementsByKey.get(`${candidate.projectId}\0${stored.eventId}`) ?? [];
      const { applied: appliedByKey, skipped: skippedByKey, undone: undoneByKey } = indexSettlementRows(settlements);
      const map = maps.get(candidate.projectId) ?? null;

      const items: ActivityEntry[] = pipelineItems.map((item) => {
        const appliedRow = lookupSettlement(appliedByKey, item);
        const skippedRow = lookupSettlement(skippedByKey, item);
        const undoneRow = lookupSettlement(undoneByKey, item);
        const outcome: ActivityEntry["outcome"] = undoneRow
          ? "undone"
          : appliedRow
            ? "applied"
            : skippedRow
              ? "skipped"
              : "pending";
        const reason = undoneRow?.reason ?? skippedRow?.reason ?? null;
        const elig = checkEligibility(
          candidate.projectId,
          stored.eventId,
          map,
          stored.source,
          item,
          appliedRow,
          undoneRow,
          cache,
        );
        const normalizeWishStatus = (value: string | null | undefined) =>
          value === "reopened" ? "open" : (value ?? null);
        return {
          storedEventId: stored.eventId,
          savedAt: appliedRow?.ts,
          changes: savedChanges(appliedRow),
          itemId: item.id,
          kind: item.kind,
          file: item.file,
          text: itemDisplayText(db, candidate.projectId, item, appliedRow, indexedTexts),
          status:
            item.kind === "wish.status"
              ? normalizeWishStatus(item.status)
              : item.kind === "wish.add"
                ? normalizeWishStatus(item.status ?? "open")
                : item.kind === "todo.done"
                  ? "done"
                  : null,
          fromStatus:
            item.kind === "wish.status"
              ? normalizeWishStatus(item.from)
              : item.kind === "todo.done"
                ? previousTodoStatus(appliedRow, item.from)
                : null,
          quote: item.quote ?? null,
          outcome,
          reason,
          canUndo: elig.ok,
          undoRefusalReason: elig.ok ? null : elig.reason,
        };
      });

      const src = stored.source;
      if (src.kind !== "meeting" && src.kind !== "thread") continue;
      const title =
        src.kind === "meeting"
          ? (src.title ?? options.meetingTitle?.(src.noteId) ?? null)
          : (src.title ?? null);
      const link = src.kind === "meeting" ? `pa-meeting://${src.noteId}` : (src.link ?? null);

      groups.push({
        id: stored.eventId,
        projectId: project.id,
        projectName: project.name,
        projectRoot: project.root,
        source: {
          kind: src.kind,
          id: sourceIdOf(src),
          ...(src.kind === "meeting" ? { noteId: src.noteId } : {}),
          title,
          link,
          occurredAt: src.occurredAt,
        },
        ts: stored.ts,
        items,
      });
    }

    const last = pageCandidates.at(-1);
    const nextCursor = hasMore && last
      ? encodeActivityCursor({ occurredAt: last.occurredAt, ts: last.ts, eventId: last.eventId, projectId: last.projectId })
      : null;

    return { version: 1, observedAt, groups, hasMore, nextCursor, ...counts };
  }

  async function undoActivity(request: ActivityUndoRequest): Promise<ActivityUndoResponse> {
    const { projectId, storedEventId, itemId, itemKind, itemText } = request;
    const entry = registry.list().find((item) => item.id === projectId);
    if (!entry) {
      return { ok: false, undone: [], refused: [], error: "not_found" };
    }

    return locks.withProject(projectId, () => {
      const allowedRoots = options.allowedRoots();
      const canonicalRoot = canonicalizePath(entry.root, homeDir);
      syncProjectLogToIndex(db, projectId, canonicalRoot, allowedRoots, homeDir, now());

      if (options.hasOpenEditor?.(entry.root) || options.hasOpenEditor?.(canonicalRoot)) {
        const refused = itemId ? [{ itemId, ...(itemKind ? { kind: itemKind } : {}), reason: "editor_open" as const }] : [];
        return { ok: false, undone: [], refused, error: "editor_open" as const };
      }

      const stored = getStoredEventById(db, projectId, storedEventId);
      if (!stored) {
        return { ok: false, undone: [], refused: [], error: "not_found" as const };
      }

      const allPipeline = stored.items.filter(isPipelineItem);
      const targets = itemId
        ? allPipeline
            .filter((i) => {
              if (i.id !== itemId) return false;
              if (itemKind && i.kind !== itemKind) return false;
              if (itemText !== undefined && i.kind === "wish.detail") {
                return normalizeSpace(i.text) === normalizeSpace(itemText);
              }
              return true;
            })
            .reverse()
        : [...allPipeline].reverse();
      if (targets.length === 0) {
        return { ok: false, undone: [], refused: [], error: "not_found" as const };
      }

      const map = registry.effectiveMap(projectId, true) ?? null;
      const undone: string[] = [];
      const refused: { itemId: string; kind?: PipelineItemKind; reason: UndoRefusalReason }[] = [];

      const settlements = db
        .query<SettlementRow, [string, string]>(
          `SELECT rowid, event_id, ts, type, item_id, item_kind, text, reason, payload_json
           FROM activity_events
           WHERE project_id = ? AND stored_event_id = ? AND type IN ('applied', 'skipped', 'undone')
           ORDER BY rowid ASC`,
        )
        .all(projectId, stored.eventId);

      const { applied: appliedByKey, undone: undoneByKey } = indexSettlementRows(settlements);
      const ts = new Date(now()).toISOString();

      for (const item of targets) {
        const elig = checkEligibility(
          projectId,
          stored.eventId,
          map,
          stored.source,
          item,
          lookupSettlement(appliedByKey, item),
          lookupSettlement(undoneByKey, item),
        );
        if (!elig.ok) {
          refused.push({ itemId: item.id, kind: item.kind, reason: elig.reason });
          continue;
        }

        const { decision, fileContent } = elig;
        const absPath = decision.absPath;
        if (!absPath) {
          refused.push({ itemId: item.id, kind: item.kind, reason: "file_readonly" });
          continue;
        }

        let nextContent: string | null = null;
        let restoredStatus: string | undefined;

        try {
          if (item.kind === "todo.add") {
            const parsed = parseTodoLines(fileContent, "Todos file");
            const task = parsed.tasks.find((t) => t.marker?.id === item.id);
            if (!task) {
              refused.push({ itemId: item.id, kind: item.kind, reason: "changed_by_user" });
              continue;
            }
            const lines = [...parsed.lines];
            const newline = fileContent.includes("\r\n") ? "\r\n" : "\n";
            const removed = safeRemoveTodoLines(lines, [task.index], newline);
            if (!removed.has(task.index)) {
              refused.push({ itemId: item.id, kind: item.kind, reason: "write_failed" });
              continue;
            }
            nextContent = lines.join("");
          } else if (item.kind === "todo.done") {
            const parsed = parseTodoLines(fileContent, "Todos file");
            const task = parsed.tasks.find((t) => t.marker?.id === item.id);
            if (!task || !task.done) {
              refused.push({ itemId: item.id, kind: item.kind, reason: "changed_by_user" });
              continue;
            }
            const status = previousTodoStatus(lookupSettlement(appliedByKey, item), item.from);
            restoredStatus = status;
            nextContent = applyTodoEdit(fileContent, {
              type: "set",
              line: task.line,
              current: task.text,
              status,
            });
          } else if (item.kind === "wish.add") {
            const model = parseWishes(fileContent);
            const wish = model.sections.flatMap((s) => s.wishes).find((w) => w.id === item.id);
            if (!wish) {
              refused.push({ itemId: item.id, kind: item.kind, reason: "changed_by_user" });
              continue;
            }
            nextContent = applyWishEdit(fileContent, {
              type: "delete",
              line: wish.line,
              textMd: wish.textMd,
            });
          } else if (item.kind === "wish.status") {
            const model = parseWishes(fileContent);
            const wish = model.sections.flatMap((s) => s.wishes).find((w) => w.id === item.id);
            if (!wish || !item.from) {
              refused.push({ itemId: item.id, kind: item.kind, reason: item.from ? "changed_by_user" : "no_previous_status" });
              continue;
            }
            const restored = item.from === "reopened" ? "open" : item.from;
            restoredStatus = restored;
            nextContent = applyWishEdit(fileContent, {
              type: "set",
              line: wish.line,
              textMd: wish.textMd,
              status: restored,
            });
          } else if (item.kind === "wish.detail") {
            const model = parseWishes(fileContent);
            const wish = model.sections.flatMap((s) => s.wishes).find((w) => w.id === item.id);
            if (!wish) {
              refused.push({ itemId: item.id, kind: item.kind, reason: "changed_by_user" });
              continue;
            }
            const lines = splitLinesPreservingEndings(fileContent);
            const { indexes, hasChildrenAt } = findDetailLineMatches(lines, wish.line, item.text);
            if (indexes.length !== 1 || hasChildrenAt(indexes[0]!)) {
              refused.push({
                itemId: item.id,
                kind: item.kind,
                reason: indexes.length === 0 ? "changed_by_user" : indexes.length > 1 ? "ambiguous_id" : "has_children",
              });
              continue;
            }
            lines.splice(indexes[0]!, 1);
            nextContent = lines.join("");
          } else {
            // progress.add
            const expectedLine = `- ${item.date} — ${item.event}`;
            const lines = splitLinesPreservingEndings(fileContent);
            const matches = findTimelineLineMatchesInBlock(lines, stored.source, expectedLine);
            if (matches.length !== 1) {
              refused.push({
                itemId: item.id,
                kind: item.kind,
                reason: matches.length === 0 ? "changed_by_user" : "ambiguous_id",
              });
              continue;
            }
            nextContent = removeTimelineLine(fileContent, matches[0]!, stored.source);
          }
        } catch {
          refused.push({ itemId: item.id, kind: item.kind, reason: "write_failed" });
          continue;
        }

        if (nextContent === null) {
          refused.push({ itemId: item.id, kind: item.kind, reason: "write_failed" });
          continue;
        }

        try {
          if (decision.policy === "pa_folder") {
            const paDir = ensurePersonalAssistantDir(canonicalRoot, projectId, allowedRoots, homeDir);
            ensureDirGitIgnored(absPath, atomicTempName(), paDir);
          }
          backupToPaHistory(canonicalRoot, projectId, allowedRoots, [absPath], homeDir);
          atomicWrite(absPath, nextContent, {
            expected: fileContent,
            beforeWrite: () => {
              if (inspectPathSegments(canonicalRoot, item.file) !== "ok") {
                throw new PathSafetyError("Target path changed while undoing");
              }
              if (resolveSafePath(absPath, canonicalRoot, allowedRoots, homeDir) !== absPath) {
                throw new PathSafetyError("Target path redirected while undoing");
              }
              if (decision.policy === "pa_folder") assertGitIgnored(absPath);
            },
          });
        } catch {
          refused.push({ itemId: item.id, kind: item.kind, reason: "write_failed" });
          continue;
        }

        const appliedRow = lookupSettlement(appliedByKey, item);
        const undoneDetailText = item.kind === "wish.detail" ? (appliedRow?.text ?? item.text) : undefined;
        const delta = item.kind === "progress.add" ? undefined :
          workChanges(item.kind.startsWith("wish.") ? "wish" : "todo", fileContent, nextContent).find(r => r.itemId === item.id);
        const undoneEvent: ActivityEvent = {
          changes: delta?.changes, relatedWishIds: delta?.relatedWishIds,
          v: 1,
          eventId: randomUUID(),
          type: "undone",
          ts,
          targetEventId: stored.eventId,
          source: stored.source,
          itemId: item.id,
          itemKind: item.kind,
          ...(restoredStatus ? { restoredStatus } : {}),
          ...(undoneDetailText !== undefined ? { text: undoneDetailText } : {}),
          file: item.file,
          reason: "user_undo",
          ...(item.quote ? { normalizedQuote: normalizeQuote(item.quote) } : {}),
        };
        appendLogEvents(canonicalRoot, projectId, allowedRoots, [undoneEvent], homeDir);
        indexLogEvents(db, projectId, [undoneEvent], now());
        undoneByKey.set(settlementKey(item.id, item.kind, undoneDetailText ?? null), {
          rowid: Number.MAX_SAFE_INTEGER,
          event_id: undoneEvent.eventId,
          ts,
          type: "undone",
          item_id: item.id,
          item_kind: item.kind,
          text: undoneDetailText ?? null,
          reason: "user_undo",
        });
        undone.push(item.id);
      }

      if (undone.length === 0) {
        return {
          ok: false,
          undone,
          refused,
          error: refused[0]?.reason ?? "write_failed",
        };
      }
      return { ok: true, undone, refused };
    });
  }

  return { listActivity, itemHistory, undoActivity };
}
