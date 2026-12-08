import { type Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { canonicalizePath } from "@pa/shared/paths";
import { z } from "zod";
import { applyWishEdit } from "../automations/wishesEdit";
import { parseWishes } from "../automations/wishesMarkdown";
import { fencedLines, parseTodoLines, splitLinesPreservingEndings } from "../todos/parser";
import { editableText, readTodos } from "../todos/todos";
import { applyTodoEdit } from "../todos/todosEdit";
import {
  getIndexedItem,
  getStoredEventById,
  indexLogEvents,
  syncProjectLogToIndex,
} from "./activityIndex";
import {
  appendLogEvents,
  normalizeQuote,
  sourceIdOf,
  StoredEventSchema,
  type ActivityEvent,
  type LogItem,
  type SourceRef,
  type StoredEvent,
} from "./activityLog";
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
  kind: PipelineItemKindSchema,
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
    kind: z.enum(["meeting", "thread"]),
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
});
export type ActivityResponse = z.infer<typeof ActivityResponseSchema>;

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
  rowid: number;
  event_id: string;
  ts: string;
  type: string;
  item_id: string | null;
  item_kind: string | null;
  text: string | null;
  reason: string | null;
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

function itemDisplayText(
  db: Database,
  projectId: string,
  item: PipelineItem,
  appliedRow: SettlementRow | undefined,
): string {
  if (item.kind === "progress.add") return `${item.date} — ${item.event}`;
  if (item.kind === "todo.add" || item.kind === "wish.add" || item.kind === "wish.detail") {
    return item.text;
  }
  if (item.kind === "todo.done") {
    if (item.text) return item.text;
    if (appliedRow?.text) return appliedRow.text;
    return getIndexedItem(db, projectId, item.id)?.text || item.id;
  }
  return getIndexedItem(db, projectId, item.id)?.text || appliedRow?.text || item.id;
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

// Counts raw trailing PA markers matching itemId across non-fenced lines (parseWishes deduplicates IDs).
function countRawWishMarkerIds(content: string, itemId: string): number {
  const lines = splitLinesPreservingEndings(content);
  const fenced = fencedLines(lines, "Wishes file");
  let count = 0;
  for (let i = 0; i < lines.length; i++) {
    if (fenced.has(i)) continue;
    const raw = (lines[i] ?? "").replace(/^\uFEFF/, "").replace(/\r?\n$/, "");
    const parsed = parseTrailingMarker(raw);
    if (parsed.marker?.id === itemId) count++;
  }
  return count;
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
  ): { source_kind: string } | null {
    return db
      .query<{ source_kind: string }, [string, string, string, string, string, number]>(
        `SELECT a.source_kind FROM activity_events a
         WHERE a.project_id = ? AND a.item_id = ? AND a.type = 'applied'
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

  function checkEligibility(
    projectId: string,
    storedEventId: string,
    map: EffectiveMap | null,
    source: SourceRef,
    item: PipelineItem,
    appliedRow: SettlementRow | undefined,
    undoneRow: SettlementRow | undefined,
  ): EligibilityResult {
    if (undoneRow) return { ok: false, reason: "already_undone" };
    if (!appliedRow) return { ok: false, reason: "not_applied" };

    const later = findLaterAppliedEvent(projectId, storedEventId, item.id, appliedRow);
    if (later) {
      return {
        ok: false,
        reason: later.source_kind === "app" ? "changed_by_user" : "changed_by_later_entry",
      };
    }

    if (!map || map.configError) return { ok: false, reason: "file_readonly" };
    const resolved = resolveMappedEntry(registry, projectId, map, item.file);
    if (!resolved || !resolved.decision.writable || !resolved.decision.absPath) {
      return { ok: false, reason: "file_readonly" };
    }
    const absPath = resolved.decision.absPath;
    if (!existsSync(absPath)) return { ok: false, reason: "file_missing" };

    if (item.kind === "todo.add" || item.kind === "todo.done") {
      if (item.kind === "todo.done" && item.from === true) {
        return { ok: false, reason: "no_previous_status" };
      }
      const file = readTodos(absPath);
      if (!file) return { ok: false, reason: "file_missing" };
      if (!editableText(file.text)) return { ok: false, reason: "file_readonly" };
      let parsed: ReturnType<typeof parseTodoLines>;
      try {
        parsed = parseTodoLines(file.text, "Todos file");
      } catch {
        return { ok: false, reason: "file_readonly" };
      }
      const matches = parsed.tasks.filter((t) => t.marker?.id === item.id);
      if (matches.length === 0) return { ok: false, reason: "changed_by_user" };
      if (matches.length > 1) return { ok: false, reason: "ambiguous_id" };
      const task = matches[0]!;
      if (item.kind === "todo.add") {
        const expectedText = appliedRow.text ?? item.text;
        const noteId = item.noteId ?? (source.kind === "meeting" ? source.noteId : undefined);
        if (task.done || task.text !== expectedText || (noteId !== undefined && task.marker?.noteId !== noteId)) {
          return { ok: false, reason: "changed_by_user" };
        }
        if (hasSurvivingChildrenForTask(parsed.lines, task)) return { ok: false, reason: "has_children" };
      } else {
        if (!task.done) return { ok: false, reason: "changed_by_user" };
      }
      return { ok: true, decision: resolved.decision, fileContent: file.text };
    }

    if (item.kind === "wish.add" || item.kind === "wish.status" || item.kind === "wish.detail") {
      const text = readText(absPath);
      if (text === undefined) return { ok: false, reason: "file_missing" };
      const rawIdCount = countRawWishMarkerIds(text, item.id);
      if (rawIdCount > 1) return { ok: false, reason: "ambiguous_id" };
      const model = parseWishes(text);
      const wishes = model.sections.flatMap((s) => s.wishes).filter((w) => w.id === item.id);
      if (wishes.length === 0) return { ok: false, reason: "changed_by_user" };
      if (wishes.length > 1) return { ok: false, reason: "ambiguous_id" };
      const wish = wishes[0]!;
      if (item.kind === "wish.add") {
        const expectedStatus = item.status ?? "open";
        const expectedText = normalizeSpace(stripSourceLink(appliedRow.text ?? item.text));
        if (
          wish.status !== expectedStatus ||
          normalizeSpace(stripSourceLink(wish.textMd)) !== expectedText ||
          Boolean(wish.detailMd)
        ) {
          return { ok: false, reason: "changed_by_user" };
        }
      } else if (item.kind === "wish.status") {
        if (!item.from) return { ok: false, reason: "no_previous_status" };
        if (wish.status !== item.status) return { ok: false, reason: "changed_by_user" };
      } else {
        const lines = splitLinesPreservingEndings(text);
        const { indexes, hasChildrenAt } = findDetailLineMatches(lines, wish.line, item.text);
        if (indexes.length === 0) return { ok: false, reason: "changed_by_user" };
        if (indexes.length > 1) return { ok: false, reason: "ambiguous_id" };
        if (hasChildrenAt(indexes[0]!)) return { ok: false, reason: "has_children" };
      }
      return { ok: true, decision: resolved.decision, fileContent: text };
    }

    // progress.add: match strictly inside this source's pa:note block.
    const text = readText(absPath);
    if (text === undefined) return { ok: false, reason: "file_missing" };
    const expectedLine = `- ${item.date} — ${item.event}`;
    const lines = splitLinesPreservingEndings(text);
    const matches = findTimelineLineMatchesInBlock(lines, source, expectedLine);
    if (matches.length === 0) return { ok: false, reason: "changed_by_user" };
    if (matches.length > 1) return { ok: false, reason: "ambiguous_id" };
    return { ok: true, decision: resolved.decision, fileContent: text };
  }

  function listActivity(params?: { projectId?: string; limit?: number }): ActivityResponse {
    const limit = Math.min(Math.max(params?.limit ?? 50, 1), 200);
    const allowedRoots = options.allowedRoots();
    const entries = params?.projectId
      ? registry.list().filter((item) => item.id === params.projectId)
      : registry.list();

    const maps = new Map<string, EffectiveMap | null>();
    const projectById = new Map(entries.map((entry) => [entry.id, entry]));
    for (const entry of entries) {
      const canonicalRoot = canonicalizePath(entry.root, homeDir);
      try {
        syncProjectLogToIndex(db, entry.id, canonicalRoot, allowedRoots, homeDir, now());
      } catch {
        // Ignore unreadable log directories during list.
      }
      maps.set(entry.id, registry.effectiveMap(entry.id, true) ?? null);
    }

    const storedRows = params?.projectId
      ? db
          .query<{ project_id: string; event_id: string; ts: string; payload_json: string }, [string, number]>(
            `SELECT project_id, event_id, ts, payload_json FROM activity_events
             WHERE project_id = ? AND type = 'stored' AND migrated = 0 AND source_kind IN ('meeting', 'thread')
             ORDER BY ts DESC, rowid DESC LIMIT ?`,
          )
          .all(params.projectId, limit)
      : db
          .query<{ project_id: string; event_id: string; ts: string; payload_json: string }, [number]>(
            `SELECT project_id, event_id, ts, payload_json FROM activity_events
             WHERE type = 'stored' AND migrated = 0 AND source_kind IN ('meeting', 'thread')
             ORDER BY ts DESC, rowid DESC LIMIT ?`,
          )
          .all(limit);

    const groups: ActivityGroup[] = [];
    for (const row of storedRows) {
      const project = projectById.get(row.project_id);
      if (!project) continue;
      let stored: StoredEvent;
      try {
        const parsed = StoredEventSchema.safeParse(JSON.parse(row.payload_json));
        if (!parsed.success) continue;
        stored = parsed.data;
      } catch {
        continue;
      }
      if (stored.source.kind !== "meeting" && stored.source.kind !== "thread") continue;
      const pipelineItems = stored.items.filter(isPipelineItem);
      if (pipelineItems.length === 0) continue;

      const settlements = db
        .query<SettlementRow, [string, string]>(
          `SELECT rowid, event_id, ts, type, item_id, item_kind, text, reason
           FROM activity_events
           WHERE project_id = ? AND stored_event_id = ? AND type IN ('applied', 'skipped', 'undone')
           ORDER BY rowid ASC`,
        )
        .all(row.project_id, stored.eventId);

      const { applied: appliedByKey, skipped: skippedByKey, undone: undoneByKey } = indexSettlementRows(settlements);

      const map = maps.get(row.project_id) ?? null;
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
        const elig = checkEligibility(row.project_id, stored.eventId, map, stored.source, item, appliedRow, undoneRow);
        return {
          storedEventId: stored.eventId,
          itemId: item.id,
          kind: item.kind,
          file: item.file,
          text: itemDisplayText(db, row.project_id, item, appliedRow),
          status:
            item.kind === "wish.status"
              ? item.status
              : item.kind === "wish.add"
                ? (item.status ?? "open")
                : item.kind === "todo.done"
                  ? "done"
                  : null,
          fromStatus:
            item.kind === "wish.status"
              ? (item.from ?? null)
              : item.kind === "todo.done"
                ? (item.from === true ? "done" : "open")
                : null,
          quote: item.quote ?? null,
          outcome,
          reason,
          canUndo: elig.ok,
          undoRefusalReason: elig.ok ? null : elig.reason,
        };
      });

      const src = stored.source;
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

    groups.sort((a, b) => {
      const cmp = b.source.occurredAt.localeCompare(a.source.occurredAt);
      return cmp !== 0 ? cmp : b.ts.localeCompare(a.ts);
    });

    return { version: 1, observedAt: new Date(now()).toISOString(), groups };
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
          `SELECT rowid, event_id, ts, type, item_id, item_kind, text, reason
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
            nextContent = applyTodoEdit(fileContent, {
              type: "set",
              line: task.line,
              current: task.text,
              done: false,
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
            restoredStatus = item.from;
            nextContent = applyWishEdit(fileContent, {
              type: "set",
              line: wish.line,
              textMd: wish.textMd,
              status: item.from,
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
        const undoneEvent: ActivityEvent = {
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

  return { listActivity, undoActivity };
}
