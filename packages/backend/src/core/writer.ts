import { workChanges } from "./workChanges";
import { type Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { canonicalizePath } from "@pa/shared/paths";
import { applyWishEdit, WishEditError } from "../automations/wishesEdit";
import { adoptWishFile } from "../automations/wishesAdopt";
import { parseWishes } from "../automations/wishesMarkdown";
import { adoptTodoFile, type IndexedOwnerMatch } from "../todos/adopt";
import { fencedLines, headingTitle, lineEnding, parseTodoLines, sectionHeadings, splitLinesPreservingEndings, survivingBlockStructure } from "../todos/parser";
import { editableText, MAX_BYTES, readTodos, TodosTooLargeError } from "../todos/todos";
import { applyTodoEdit, TodoEditError } from "../todos/todosEdit";
import {
  getIndexedItem,
  getLastStatusTsExcludingSource,
  getProjectKnownIds,
  indexLogEvents,
  isItemSolelyOwnedBySource,
  isItemTombstoned,
  listOwnedItemsForSource,
  listPendingAppStoredEvents,
  listPendingStoredEvents,
  syncProjectLogToIndex,
  TIMELINE_CLEAR_SENTINEL,
  type IndexedItem,
} from "./activityIndex";
import {
  appendLogEvents,
  sourceIdOf,
  type ActivityEvent,
  type LogItem,
  type SourceRef,
  type StoredEvent,
} from "./activityLog";
import { MAX_SUB_POINTS } from "./itemText";
import {
  backupToPaHistory,
  classifyListWrite,
  ensurePersonalAssistantDir,
  inspectPathSegments,
  type EffectiveMap,
  type ListWriteDecision,
  type OwnedBackup,
} from "./fileMap";
import { formatPaMarker, markerSnooze, manualFields, parseTrailingMarker, withMarkerTokens } from "./markers";
import { isSetAside, isUserMarked, setAsideTodoLines, titleKey } from "./setAside";
import { createProjectLocks, type ProjectLocks } from "./projectLock";
import { type ProjectRegistry } from "./registry";
import {
  assertGitIgnored,
  atomicTempName,
  atomicWrite,
  backupFiles,
  ensureDirGitIgnored,
  PathSafetyError,
  readText,
  resolveSafePath,
} from "./safety";

export type WriteItemResult = {
  itemId: string;
  kind: LogItem["kind"];
  file: string;
  status: "applied" | "skipped" | "deferred";
  reason?: string;
  text?: string;
  itemStatus?: string;
  previousStatus?: string;
};

export type PureWriteResult = {
  content: string;
  changed: boolean;
  results: WriteItemResult[];
  removedIds?: string[];
  skippedRemoveIds?: string[];
};

const taskSignature = (task: {
  text: string;
  indent: string;
  bullet: string;
  status: string;
  note: string | null;
  marker: { id: string | null; noteId: number | null; wishIds: readonly string[]; wishCoverage: string } | null;
}) =>
  `${task.indent}\0${task.bullet}\0${task.status}\0${task.marker?.id ?? ""}\0${task.marker?.noteId ?? ""}\0${task.marker?.wishIds.join(",") ?? ""}\0${task.marker?.wishCoverage ?? "full"}\0${task.note ?? ""}\0${task.text}`;

// True when a task item has surviving non-blank sub-bullets or continuation lines not also being removed.
function hasSurvivingChildren(lines: readonly string[], task: { line: number; endLine: number }, removeSet: ReadonlySet<number>): boolean {
  for (let lineNum = task.line + 1; lineNum <= task.endLine; lineNum++) {
    const idx = lineNum - 1;
    if (!removeSet.has(idx) && (lines[idx] ?? "").trim().length > 0) return true;
  }
  return false;
}

// Removes line indexes in one AST check when surviving tasks, parentage, headings, and code blocks stay intact; falls back bottom-to-top.
export function safeRemoveTodoLines(lines: string[], removeIndexes: readonly number[], newline: string): Set<number> {
  const removed = new Set<number>();
  if (removeIndexes.length === 0) return removed;
  const sortedDesc = [...new Set(removeIndexes)].sort((a, b) => b - a);
  const removeSet = new Set(sortedDesc);
  const beforeText = lines.join("");
  const before = parseTodoLines(beforeText, "Todos file");
  const byIndex = new Map(before.tasks.map((t) => [t.index, t]));
  const intact = (
    beforeDoc: string,
    afterDoc: string,
    after: ReturnType<typeof parseTodoLines>,
    ref: ReturnType<typeof parseTodoLines>,
    excludedLineNums: ReadonlySet<number>,
    expectedSigs: string[],
  ) =>
    Bun.deepEquals(after.codeBlockSignatures, ref.codeBlockSignatures) &&
    Bun.deepEquals(after.headingSignatures, ref.headingSignatures) &&
    Bun.deepEquals(after.tasks.map(taskSignature), expectedSigs) &&
    survivingBlockStructure(beforeDoc, excludedLineNums) === survivingBlockStructure(afterDoc);

  const canBatch = sortedDesc.every((index) => {
    const task = byIndex.get(index);
    return !task || !hasSurvivingChildren(lines, task, removeSet);
  });
  if (canBatch) {
    const expectedSigs = before.tasks.filter((t) => !removeSet.has(t.index)).map(taskSignature);
    const excludedLineNums = new Set(sortedDesc.map((i) => i + 1));
    const saved = sortedDesc.map((index) => [index, lines[index] ?? ""] as const);
    for (const [index] of saved) lines[index] = "";
    try {
      const afterDoc = lines.join("");
      if (intact(beforeText, afterDoc, parseTodoLines(afterDoc, "Todos file"), before, excludedLineNums, expectedSigs)) {
        for (const index of sortedDesc) removed.add(index);
        return removed;
      }
    } catch {
      // Fall through to bottom-to-top per-line validation.
    }
    for (const [index, original] of saved) lines[index] = original;
  }
  for (const index of sortedDesc) {
    const original = lines[index] ?? "";
    const currentDoc = lines.join("");
    const current = parseTodoLines(currentDoc, "Todos file");
    const task = current.tasks.find((t) => t.index === index);
    if (task && hasSurvivingChildren(current.lines, task, new Set([index]))) continue;
    const keepSigs = current.tasks.filter((t) => t.index !== index).map(taskSignature);
    const excludedLineNums = new Set([index + 1]);
    lines[index] = "";
    let ok = false;
    try {
      const afterDoc = lines.join("");
      ok = intact(currentDoc, afterDoc, parseTodoLines(afterDoc, "Todos file"), current, excludedLineNums, keepSigs);
    } catch {
      ok = false;
    }
    if (!ok) {
      lines[index] = newline;
      try {
        const afterDoc = lines.join("");
        ok = intact(currentDoc, afterDoc, parseTodoLines(afterDoc, "Todos file"), current, excludedLineNums, keepSigs);
      } catch {
        ok = false;
      }
      if (!ok) lines[index] = original;
    }
    if (ok) removed.add(index);
  }
  return removed;
}

// Items without a heading land here; `New` is the name older files still carry.
const UNSORTED = "Unsorted";
const LEGACY_UNSORTED = "New";

/** Heading identity for matching: Unicode-normalized and case-insensitive. */
const headingKey = (title: string) => title.normalize("NFC").toLowerCase();

/** The heading a new section gets: the model's name if it reads back as itself, else Unsorted. */
const sectionName = (heading: string | null | undefined) => {
  const name = headingTitle(heading ?? "");
  return name && !name.includes("<!--") && headingTitle(`## ${name}`) === name ? name : UNSORTED;
};

/** Where an item for the requested heading goes: that section as named, else its cleaned name, Unsorted, or a legacy `New`. */
const sectionFor = (lines: readonly string[], requested: string | null | undefined) => {
  const headings = sectionHeadings(lines);
  const name = sectionName(requested);
  const fallback = headingKey(name) === headingKey(UNSORTED);
  const keys = [requested?.replace(/\s+/g, " ").trim() ?? "", name, fallback ? LEGACY_UNSORTED : ""].filter(Boolean);
  for (const key of keys) {
    const insertAt = sectionEnd(lines, headings, key);
    if (insertAt >= 0) return { name, insertAt };
  }
  return { name, insertAt: -1 };
};

function sectionEnd(lines: readonly string[], headings: ReturnType<typeof sectionHeadings>, title: string): number {
  const at = headings.findIndex((h) => h.title && headingKey(h.title) === headingKey(title));
  if (at < 0) return -1;
  const { index } = headings[at]!;
  // Any next heading ends the section, so an item never lands under a deeper subheading the lists file it under.
  let end = headings[at + 1]?.index ?? lines.length;
  while (end > index + 1 && (lines[end - 1] ?? "").trim() === "") end--;
  return end;
}

function appendTodoLineSafely(base: string, lineText: string, id: string, expectedText: string, heading?: string | null): string | null {
  const newline = base.includes("\r\n") ? "\r\n" : "\n";
  const beforeBase = parseTodoLines(base, "Todos file");
  const expectedCount = beforeBase.tasks.length + 1;
  const parsesCleanly = (candidate: string) => {
    try {
      const parsedAfter = parseTodoLines(candidate, "Todos file");
      return (
        parsedAfter.tasks.length === expectedCount &&
        Bun.deepEquals(parsedAfter.codeBlockSignatures, beforeBase.codeBlockSignatures) &&
        parsedAfter.tasks.some((t) => t.marker?.id === id && t.text === expectedText)
      );
    } catch {
      return false;
    }
  };
  if (heading) {
    const lines = splitLinesPreservingEndings(base);
    const { name, insertAt } = sectionFor(lines, heading);
    if (insertAt >= 0) {
      const copy = [...lines];
      if (insertAt > 0 && !lineEnding(copy[insertAt - 1] ?? "")) {
        copy[insertAt - 1] = `${copy[insertAt - 1]}${newline}`;
      }
      // A section ending in an HTML block needs a blank line, or the block absorbs the item.
      for (const gap of [[], [newline]]) {
        const placed = [...copy.slice(0, insertAt), ...gap, `${lineText}${newline}`, ...copy.slice(insertAt)].join("");
        if (parsesCleanly(placed)) return placed;
      }
    } else {
      // A heading the file doesn't have yet starts a new section at the end.
      const gap = !base || /(?:^|\n)\r?\n$/.test(base) ? "" : base.endsWith("\n") ? newline : newline + newline;
      const withSection = `${base}${gap}## ${name}${newline}${newline}${lineText}${newline}`;
      if (parsesCleanly(withSection)) return withSection;
    }
  }
  const tight = `${base}${base && !base.endsWith("\n") ? newline : ""}${lineText}${newline}`;
  if (parsesCleanly(tight)) return tight;
  const gapped = `${base}${!base || /(?:^|\n)\r?\n$/.test(base) ? "" : base.endsWith("\n") ? newline : newline + newline}${lineText}${newline}`;
  return parsesCleanly(gapped) ? gapped : null;
}

// Pure writer for a to-do file: takes file text + items and returns new text + per-item results without side effects.
export function applyItemsToTodoFile(
  source: string,
  items: readonly LogItem[],
  options?: {
    source?: SourceRef;
    deferredItemIds?: ReadonlySet<string>;
    deferAll?: boolean;
    removeIds?: readonly { itemId: string; expectedText: string; expectedStatus?: string | null }[];
  },
): PureWriteResult {
  const results: WriteItemResult[] = [];
  const removedIds: string[] = [];
  const skippedRemoveIds: string[] = [];
  if (source && !editableText(source)) {
    for (const item of items) {
      results.push({ itemId: item.id, kind: item.kind, file: item.file, status: "skipped", reason: "uneditable" });
    }
    for (const rem of options?.removeIds ?? []) skippedRemoveIds.push(rem.itemId);
    return { content: source, changed: false, results, removedIds, skippedRemoveIds };
  }
  let content = source;
  const newline = source.includes("\r\n") ? "\r\n" : "\n";
  const hasBom = source.startsWith("\uFEFF");
  const noteId = options?.source?.kind === "meeting" ? options.source.noteId : null;

  try {
    parseTodoLines(content, "Todos file");
  } catch {
    for (const item of items) {
      results.push({ itemId: item.id, kind: item.kind, file: item.file, status: "skipped", reason: "unparseable" });
    }
    for (const rem of options?.removeIds ?? []) skippedRemoveIds.push(rem.itemId);
    return { content: source, changed: false, results, removedIds, skippedRemoveIds };
  }

  // First process any requested removals (only removing lines whose marker ID, text, and checkbox status match logged values).
  if (options?.removeIds && options.removeIds.length > 0) {
    const parsed = parseTodoLines(content, "Todos file");
    const removeAside = setAsideTodoLines(parsed.tasks);
    const lines = [...parsed.lines];
    const removeIndexes: number[] = [];
    const indexToRemId = new Map<number, string>();
    for (const rem of options.removeIds) {
      if (options.deferAll || options.deferredItemIds?.has(rem.itemId)) continue;
      // Require unique ID in the entire file BEFORE checking text and status (never delete on ambiguous IDs).
      const idMatches = parsed.tasks.filter((t) => t.marker?.id === rem.itemId);
      const only = idMatches.length === 1 ? idMatches[0] : undefined;
      if (
        only &&
        !removeAside.has(only.line) &&
        !markerSnooze(only.marker) && !manualFields(only.marker) &&
        only.text === rem.expectedText &&
        (rem.expectedStatus === undefined || rem.expectedStatus === null || only.status === rem.expectedStatus)
      ) {
        removeIndexes.push(only.index);
        indexToRemId.set(only.index, rem.itemId);
      } else {
        skippedRemoveIds.push(rem.itemId);
      }
    }
    if (removeIndexes.length > 0) {
      const actuallyRemoved = safeRemoveTodoLines(lines, removeIndexes, newline);
      for (const [idx, remId] of indexToRemId) {
        if (actuallyRemoved.has(idx)) removedIds.push(remId);
        else skippedRemoveIds.push(remId);
      }
      content = lines.join("");
      if (hasBom && content && !content.startsWith("\uFEFF")) content = `\uFEFF${content}`;
    }
  }

  for (const item of items) {
    if (options?.deferAll || options?.deferredItemIds?.has(item.id)) {
      results.push({ itemId: item.id, kind: item.kind, file: item.file, status: "deferred", reason: "open_editor" });
      continue;
    }

    if (item.kind === "todo.add") {
      const parsed = parseTodoLines(content, "Todos file");
      const existing = parsed.tasks.find((t) => t.marker?.id === item.id);
      if (existing) {
        // Concept §2: an add is applied when its id is already in the file (crash replay is harmless).
        results.push({
          itemId: item.id,
          kind: item.kind,
          file: item.file,
          status: "applied",
          text: existing.text,
          itemStatus: existing.status,
        });
        continue;
      }
      const cleanText = item.text.replace(/\s+/g, " ").trim();
      if (!cleanText || cleanText.includes("<!--")) {
        results.push({ itemId: item.id, kind: item.kind, file: item.file, status: "skipped", reason: "invalid_text" });
        continue;
      }
      const current = parseTodoLines(content, "Todos file");
      const asideLines = setAsideTodoLines(current.tasks);
      if (current.tasks.some((task) => asideLines.has(task.line) && titleKey(task.text) === titleKey(cleanText))) {
        results.push({ itemId: item.id, kind: item.kind, file: item.file, status: "skipped", reason: "set_aside" });
        continue;
      }
      const addStatus = item.status ?? "open";
      const box = addStatus === "done" ? "x" : addStatus === "partly" ? "/" : addStatus === "parked" ? "-" : " ";
      const marker = formatPaMarker(item.id, {
        noteId,
        wishIds: item.wishIds,
        wishCoverage: item.wishCoverage,
        extraTokens: withMarkerTokens(item.waitingOnUser ? ["waiting=auto"] : [], { category: item.category ?? undefined }),
      });
      const lineText = `- [${box}] ${cleanText} ${marker}`;
      // Extracted to-dos without a heading land under `## Unsorted` when the file already has headings; empty/headingless files append directly.
      const hasHeadings = parseTodoLines(content, "Todos file").headingSignatures.length > 0;
      const blank = item.heading !== undefined && !item.heading?.trim();
      const fallback = blank && options?.source?.kind !== "app" && hasHeadings ? UNSORTED : null;
      const targetHeading = item.heading?.trim() || fallback;
      const next = appendTodoLineSafely(content, lineText, item.id, cleanText, targetHeading);
      if (next === null || Buffer.byteLength(next) > MAX_BYTES || !editableText(next)) {
        results.push({ itemId: item.id, kind: item.kind, file: item.file, status: "skipped", reason: "unsafe_append" });
        continue;
      }
      content = hasBom && next && !next.startsWith("\uFEFF") ? `\uFEFF${next}` : next;
      results.push({ itemId: item.id, kind: item.kind, file: item.file, status: "applied", text: cleanText, itemStatus: addStatus });
      continue;
    }

    if (item.kind === "todo.done") {
      const parsed = parseTodoLines(content, "Todos file");
      let matches = parsed.tasks.filter((t) => t.marker?.id === item.id);
      if (matches.length === 0 && item.id.startsWith("text:") && item.text) {
        // Fallback only for deferred completions of tasks that were unmarked while an editor session was open.
        matches = parsed.tasks.filter((t) => t.text === item.text);
      }
      if (matches.length !== 1) {
        results.push({
          itemId: item.id,
          kind: item.kind,
          file: item.file,
          status: "skipped",
          reason: matches.length === 0 ? "item_not_found" : "duplicate_id",
        });
        continue;
      }
      const target = matches[0]!;
      if (target.done) {
        results.push({ itemId: item.id, kind: item.kind, file: item.file, status: "applied", text: target.text, itemStatus: "done" });
        continue;
      }
      if (setAsideTodoLines(parsed.tasks).has(target.line)) {
        results.push({ itemId: item.id, kind: item.kind, file: item.file, status: "skipped", reason: "set_aside" });
        continue;
      }
      if (item.from !== undefined && target.done !== item.from) {
        results.push({ itemId: item.id, kind: item.kind, file: item.file, status: "skipped", reason: "changed_since_digest" });
        continue;
      }
      try {
        content = applyTodoEdit(content, { type: "set", line: target.line, current: target.text, done: true });
        results.push({ itemId: item.id, kind: item.kind, file: item.file, status: "applied", text: target.text, itemStatus: "done", previousStatus: target.status });
      } catch {
        results.push({ itemId: item.id, kind: item.kind, file: item.file, status: "skipped", reason: "edit_failed" });
      }
      continue;
    }

    if (item.kind === "todo.set") {
      const parsed = parseTodoLines(content, "Todos file");
      const matches = parsed.tasks.filter((t) => t.marker?.id === item.id);
      if (matches.length !== 1) {
        results.push({
          itemId: item.id,
          kind: item.kind,
          file: item.file,
          status: "skipped",
          reason: matches.length === 0 ? "item_not_found" : "duplicate_id",
        });
        continue;
      }
      const target = matches[0]!;
      try {
        const next = applyTodoEdit(content, {
          type: "set",
          line: target.line,
          current: target.text,
          done: item.done,
          status: item.status,
          text: item.text,
        });
        if (Buffer.byteLength(next) > MAX_BYTES || !editableText(next)) {
          results.push({ itemId: item.id, kind: item.kind, file: item.file, status: "skipped", reason: "too_large" });
          continue;
        }
        content = next;
        const nextText = item.text !== undefined ? item.text.replace(/\s+/g, " ").trim() : target.text;
        const nextStatus =
          item.status !== undefined
            ? item.status
            : item.done !== undefined
              ? (item.done ? "done" : "open")
              : target.status;
        results.push({
          itemId: item.id,
          kind: item.kind,
          file: item.file,
          status: "applied",
          text: nextText,
          itemStatus: nextStatus,
        });
      } catch (error) {
        const reason = error instanceof TodoEditError ? error.code : "edit_failed";
        results.push({ itemId: item.id, kind: item.kind, file: item.file, status: "skipped", reason });
      }
      continue;
    }

    if (item.kind === "todo.delete") {
      const parsed = parseTodoLines(content, "Todos file");
      const matches = parsed.tasks.filter((t) => t.marker?.id === item.id);
      if (matches.length !== 1) {
        results.push({
          itemId: item.id,
          kind: item.kind,
          file: item.file,
          status: "skipped",
          reason: matches.length === 0 ? "item_not_found" : "duplicate_id",
        });
        continue;
      }
      const target = matches[0]!;
      if (item.text !== undefined && target.text !== item.text) {
        results.push({ itemId: item.id, kind: item.kind, file: item.file, status: "skipped", reason: "changed_since_stored" });
        continue;
      }
      const lines = [...parsed.lines];
      const removed = safeRemoveTodoLines(lines, [target.index], newline);
      if (!removed.has(target.index)) {
        results.push({ itemId: item.id, kind: item.kind, file: item.file, status: "skipped", reason: "structural_guard" });
        continue;
      }
      content = lines.join("");
      if (hasBom && content && !content.startsWith("\uFEFF")) content = `\uFEFF${content}`;
      results.push({ itemId: item.id, kind: item.kind, file: item.file, status: "applied", text: target.text });
      continue;
    }

    results.push({ itemId: item.id, kind: item.kind, file: item.file, status: "skipped", reason: "unsupported_kind" });
  }

  return { content, changed: content !== source, results, removedIds, skippedRemoveIds };
}

// Pure writer for a wishes file: handles wish.add, wish.status, wish.detail, wish.set, wish.delete, and unedited removals.
export function applyItemsToWishFile(
  source: string,
  items: readonly LogItem[],
  options?: {
    source?: SourceRef;
    deferredItemIds?: ReadonlySet<string>;
    deferAll?: boolean;
    removeIds?: readonly { itemId: string; expectedText: string; expectedStatus?: string | null }[];
  },
): PureWriteResult {
  const results: WriteItemResult[] = [];
  const removedIds: string[] = [];
  const skippedRemoveIds: string[] = [];
  let content = source;
  const noteId = options?.source?.kind === "meeting" ? options.source.noteId : null;
  const newline = source.includes("\r\n") ? "\r\n" : "\n";

  const findWishById = (md: string, id: string) => {
    const lines = splitLinesPreservingEndings(md);
    const parsed = parseWishes(md);
    const matches: { line: number; textMd: string; status: string; detailMd: string | null; note: string | null; manualFields?: boolean; snoozedUntil: string | null }[] = [];
    for (const section of parsed.sections) {
      for (const wish of section.wishes) {
        if (wish.id !== id) continue;
        const rawLine = (lines[wish.line - 1] ?? "").replace(/\r?\n$/, "");
        const trailing = parseTrailingMarker(rawLine);
        if (trailing.marker?.id === id) {
          matches.push({ line: wish.line, textMd: wish.textMd, status: wish.status, detailMd: wish.detailMd, note: wish.note, manualFields: manualFields(trailing.marker), snoozedUntil: markerSnooze(trailing.marker) });
        }
      }
    }
    return matches;
  };

  const stripSourceLink = (textMd: string) =>
    textMd.replace(/\s*\(\[[^\]]*\]\(<(?:pa-meeting:\/\/\d+|https?:\/\/[^>]+|t3-thread:\/\/[^>]+)>\)\)\s*$/, "").trim();

  // First process any requested removals (only removing wishes whose marker ID, text, status match AND have no detail sub-bullets or notes).
  if (options?.removeIds && options.removeIds.length > 0) {
    for (const rem of options.removeIds) {
      if (options.deferAll || options.deferredItemIds?.has(rem.itemId)) continue;
      const matches = findWishById(content, rem.itemId);
      if (matches.length !== 1) {
        skippedRemoveIds.push(rem.itemId);
        continue;
      }
      const target = matches[0]!;
      // Never delete a wish that carries detail sub-bullets, a note, or the user's park or snooze.
      if ((target.detailMd && target.detailMd.trim().length > 0) || target.note || isUserMarked(target)) {
        skippedRemoveIds.push(rem.itemId);
        continue;
      }
      const textMatches = target.textMd === rem.expectedText || stripSourceLink(target.textMd) === rem.expectedText;
      const statusMatches = rem.expectedStatus === undefined || rem.expectedStatus === null || target.status === rem.expectedStatus;
      if (!textMatches || !statusMatches) {
        skippedRemoveIds.push(rem.itemId);
        continue;
      }
      try {
        content = applyWishEdit(content, { type: "delete", line: target.line, textMd: target.textMd });
        removedIds.push(rem.itemId);
      } catch {
        skippedRemoveIds.push(rem.itemId);
      }
    }
  }


  for (const item of items) {
    if (options?.deferAll || options?.deferredItemIds?.has(item.id)) {
      results.push({ itemId: item.id, kind: item.kind, file: item.file, status: "deferred", reason: "open_editor" });
      continue;
    }

    if (item.kind === "wish.add") {
      const existing = findWishById(content, item.id);
      if (existing.length > 0) {
        results.push({
          itemId: item.id,
          kind: item.kind,
          file: item.file,
          status: "applied",
          text: existing[0]!.textMd,
          itemStatus: existing[0]!.status,
        });
        continue;
      }
      const status = item.status === "reopened" ? "open" : (item.status ?? "open");
      const cleanText = item.text.replace(/\s+/g, " ").trim();
      if (!cleanText || cleanText.includes("<!--")) {
        results.push({ itemId: item.id, kind: item.kind, file: item.file, status: "skipped", reason: "invalid_text" });
        continue;
      }
      if (
        parseWishes(content).sections.some((section) =>
          section.wishes.some((wish) => isSetAside(wish) && titleKey(wish.textMd) === titleKey(cleanText)),
        )
      ) {
        results.push({ itemId: item.id, kind: item.kind, file: item.file, status: "skipped", reason: "set_aside" });
        continue;
      }
      const statusEmoji = status === "done" ? "✅" : status === "partly" ? "🟡" : status === "parked" ? "⏸️" : "⬜";
      const lineText = `- ${statusEmoji} ${cleanText} ${formatPaMarker(item.id, { noteId, extraTokens: withMarkerTokens(item.waitingOnUser ? ["waiting=auto"] : [], { category: item.category ?? undefined }) })}`;
      const lines = splitLinesPreservingEndings(content);
      const { name: heading, insertAt } = sectionFor(lines, item.heading);
      const tryInsert = (withBlankGap: boolean): string => {
        if (insertAt >= 0) {
          const copy = [...lines];
          if (insertAt > 0 && !lineEnding(copy[insertAt - 1] ?? "")) copy[insertAt - 1] = `${copy[insertAt - 1]}${newline}`;
          copy.splice(insertAt, 0, ...(withBlankGap ? [newline, `${lineText}${newline}`] : [`${lineText}${newline}`]));
          return copy.join("");
        }
        const gap = !content || /(?:^|\n)\r?\n$/.test(content) ? "" : content.endsWith("\n") ? newline : newline + newline;
        return `${content}${gap}## ${heading}${newline}${newline}${lineText}${newline}`;
      };
      // Authenticate that the inserted wish is visible to parseWishes (not absorbed by an open HTML block like <div>).
      let candidate = tryInsert(false);
      if (findWishById(candidate, item.id).length !== 1) {
        candidate = tryInsert(true);
      }
      if (findWishById(candidate, item.id).length !== 1) {
        results.push({ itemId: item.id, kind: item.kind, file: item.file, status: "skipped", reason: "unsafe_append" });
        continue;
      }
      content = candidate;
      results.push({ itemId: item.id, kind: item.kind, file: item.file, status: "applied", text: cleanText, itemStatus: status });
      continue;
    }

    if (item.kind === "wish.status" || item.kind === "wish.set") {
      const matches = findWishById(content, item.id);
      if (matches.length !== 1) {
        results.push({
          itemId: item.id,
          kind: item.kind,
          file: item.file,
          status: "skipped",
          reason: matches.length === 0 ? "item_not_found" : "duplicate_id",
        });
        continue;
      }
      const target = matches[0]!;
      const normalizedStatus = item.status === "reopened" ? "open" : item.status;
      if (item.kind === "wish.status") {
        if (isSetAside(target)) {
          results.push({ itemId: item.id, kind: item.kind, file: item.file, status: "skipped", reason: "set_aside" });
          continue;
        }
        const expectedFrom = item.from === "reopened" ? "open" : item.from;
        if (target.status === normalizedStatus) {
          results.push({ itemId: item.id, kind: item.kind, file: item.file, status: "applied", text: target.textMd, itemStatus: normalizedStatus });
          continue;
        }
        if (expectedFrom && target.status !== expectedFrom) {
          results.push({ itemId: item.id, kind: item.kind, file: item.file, status: "skipped", reason: "changed_since_digest" });
          continue;
        }
      }
      try {
        content = applyWishEdit(content, {
          type: "set",
          line: target.line,
          textMd: target.textMd,
          status: normalizedStatus,
          text: item.kind === "wish.set" ? item.text : undefined,
        });
        results.push({
          itemId: item.id,
          kind: item.kind,
          file: item.file,
          status: "applied",
          text: item.kind === "wish.set" && item.text !== undefined ? item.text.replace(/\s+/g, " ").trim() : target.textMd,
          itemStatus: normalizedStatus ?? target.status,
          previousStatus: target.status,
        });
      } catch (error) {
        const reason = error instanceof WishEditError ? error.code : "edit_failed";
        results.push({ itemId: item.id, kind: item.kind, file: item.file, status: "skipped", reason });
      }
      continue;
    }

    if (item.kind === "wish.detail") {
      const matches = findWishById(content, item.id);
      if (matches.length !== 1) {
        results.push({
          itemId: item.id,
          kind: item.kind,
          file: item.file,
          status: "skipped",
          reason: matches.length === 0 ? "item_not_found" : "duplicate_id",
        });
        continue;
      }
      if (isSetAside(matches[0]!)) {
        results.push({ itemId: item.id, kind: item.kind, file: item.file, status: "skipped", reason: "set_aside" });
        continue;
      }
      const detailLine = `  - ${item.text.replace(/\s+/g, " ").trim()}`;
      const lines = splitLinesPreservingEndings(content);
      const startIdx = matches[0]!.line - 1;
      let endIdx = startIdx + 1;
      let subPoints = 0;
      while (endIdx < lines.length && /^(?:[ \t]{2,}|\t)/.test(lines[endIdx] ?? "")) {
        if (/^[ \t]+[-*+][ \t]+(?!Note:)/i.test(lines[endIdx] ?? "")) subPoints++;
        if ((lines[endIdx] ?? "").replace(/\r?\n$/, "") === detailLine) {
          results.push({ itemId: item.id, kind: item.kind, file: item.file, status: "applied", text: item.text });
          endIdx = -1;
          break;
        }
        endIdx++;
      }
      if (endIdx < 0) continue;
      if (subPoints >= MAX_SUB_POINTS) {
        results.push({ itemId: item.id, kind: item.kind, file: item.file, status: "skipped", reason: "detail_limit" });
        continue;
      }
      if (endIdx > 0 && !lineEnding(lines[endIdx - 1] ?? "")) lines[endIdx - 1] = `${lines[endIdx - 1]}${newline}`;
      lines.splice(endIdx, 0, `${detailLine}${newline}`);
      content = lines.join("");
      results.push({ itemId: item.id, kind: item.kind, file: item.file, status: "applied", text: item.text });
      continue;
    }

    if (item.kind === "wish.delete") {
      const matches = findWishById(content, item.id);
      if (matches.length !== 1) {
        results.push({
          itemId: item.id,
          kind: item.kind,
          file: item.file,
          status: "skipped",
          reason: matches.length === 0 ? "item_not_found" : "duplicate_id",
        });
        continue;
      }
      try {
        content = applyWishEdit(content, { type: "delete", line: matches[0]!.line, textMd: matches[0]!.textMd });
        results.push({ itemId: item.id, kind: item.kind, file: item.file, status: "applied", text: matches[0]!.textMd });
      } catch (error) {
        const reason = error instanceof WishEditError ? error.code : "edit_failed";
        results.push({ itemId: item.id, kind: item.kind, file: item.file, status: "skipped", reason });
      }
      continue;
    }

    results.push({ itemId: item.id, kind: item.kind, file: item.file, status: "skipped", reason: "unsupported_kind" });
  }

  return { content, changed: content !== source, results, removedIds, skippedRemoveIds };
}

function timelineBlockRange(lines: readonly string[], blockKey: string) {
  const start = `<!-- pa:note:${blockKey} -->`;
  const end = `<!-- /pa:note:${blockKey} -->`;
  const fenced = fencedLines(lines, "Timeline file");
  const bare = (index: number) => (lines[index] ?? "").replace(/\r?\n$/, "");
  const from = lines.findIndex((_, index) => !fenced.has(index) && bare(index) === start);
  let to = from;
  while (to >= 0 && ++to < lines.length && !fenced.has(to) && !bare(to).startsWith("<!-- ")) {}
  if (from >= 0 && to < lines.length && bare(to) === end) return { from, to };
  return undefined;
}

// Pure writer for a timeline file: manages `pa:note:<source>` blocks and idempotent progress.add entries without overwriting human edits.
export function applyItemsToTimelineFile(
  source: string,
  items: readonly LogItem[],
  options?: { source?: SourceRef; clearBlock?: boolean; expectedBlockHash?: string | null },
): PureWriteResult {
  const results: WriteItemResult[] = [];
  const progressItems = items.filter((item): item is Extract<LogItem, { kind: "progress.add" }> => item.kind === "progress.add");
  const blockKey = options?.source ? sourceIdOf(options.source) : "app";
  const lines = source ? splitLinesPreservingEndings(source) : [];
  const range = timelineBlockRange(lines, blockKey);
  const existingBlockText = range ? lines.slice(range.from, range.to + 1).join("") : null;
  const blockEditedByUser =
    existingBlockText !== null &&
    options?.expectedBlockHash !== undefined &&
    (options.expectedBlockHash === null ||
      Bun.CryptoHasher.hash("sha256", existingBlockText, "hex") !== options.expectedBlockHash);

  if (progressItems.length === 0) {
    if (options?.clearBlock && range) {
      if (blockEditedByUser) {
        return {
          content: source,
          changed: false,
          results: [
            { itemId: TIMELINE_CLEAR_SENTINEL, kind: "progress.add", file: "", status: "skipped", reason: "edited_by_user" },
          ],
        };
      }
      const next = [...lines.slice(0, range.from), ...lines.slice(range.to + 1)].join("");
      return {
        content: next,
        changed: next !== source,
        results: [
          { itemId: TIMELINE_CLEAR_SENTINEL, kind: "progress.add", file: "", status: "applied" },
        ],
      };
    }
    if (options?.clearBlock) {
      return {
        content: source,
        changed: false,
        results: [
          { itemId: TIMELINE_CLEAR_SENTINEL, kind: "progress.add", file: "", status: "applied" },
        ],
      };
    }
    return {
      content: source,
      changed: false,
      results: items.map((item) => ({ itemId: item.id, kind: item.kind, file: item.file, status: "skipped", reason: "unsupported_kind" })),
    };
  }
  const newline = source.includes("\r\n") ? "\r\n" : "\n";
  const entryLines = progressItems.map((p) => `- ${p.date} — ${p.event}`);
  const block = [`<!-- pa:note:${blockKey} -->`, ...entryLines, `<!-- /pa:note:${blockKey} -->`].join(newline);
  if (range && blockEditedByUser) {
    // Allow idempotent replay when the existing block already matches our exact target block.
    const existingTrimmed = existingBlockText!.replace(/\r?\n$/, "");
    if (existingTrimmed !== block) {
      return {
        content: source,
        changed: false,
        results: items.map((item) =>
          item.kind === "progress.add"
            ? { itemId: item.id, kind: item.kind, file: item.file, status: "skipped", reason: "edited_by_user" }
            : { itemId: item.id, kind: item.kind, file: item.file, status: "skipped", reason: "unsupported_kind" },
        ),
      };
    }
  }
  let next: string;
  if (range) {
    next = [...lines.slice(0, range.from), block + lineEnding(lines[range.to] ?? ""), ...lines.slice(range.to + 1)].join("");
  } else {
    next = `${source}${source && !source.endsWith("\n") ? newline : ""}${block}${newline}`;
  }
  for (const item of items) {
    if (item.kind === "progress.add") {
      results.push({ itemId: item.id, kind: item.kind, file: item.file, status: "applied", text: `${item.date} — ${item.event}` });
    } else {
      results.push({ itemId: item.id, kind: item.kind, file: item.file, status: "skipped", reason: "unsupported_kind" });
    }
  }
  return { content: next, changed: next !== source, results };
}

export type ProjectWriterOptions = {
  db: Database;
  registry: ProjectRegistry;
  allowedRoots: () => readonly string[];
  backupDir: string;
  homeDir?: string;
  locks?: ProjectLocks;
  hasOpenTodoSession?: () => boolean;
  hasOpenWishSession?: (projectRoot: string) => boolean;
  now?: () => number;
};

// Stateful writer coordinating per-project locks, adoption, append-only logging, atomic file writes, undo, and sweeping.
export function createProjectWriter(options: ProjectWriterOptions) {
  const { db, registry, backupDir, homeDir, now = Date.now } = options;
  const locks = options.locks ?? createProjectLocks();

  const stripWishSourceLink = (textMd: string) =>
    textMd.replace(/\s*\(\[[^\]]*\]\(<(?:pa-meeting:\/\/\d+|https?:\/\/[^>]+|t3-thread:\/\/[^>]+)>\)\)\s*$/, "").trim();

  function ownerMatcherFor(projectId: string, relPath: string): (id: string, text: string) => IndexedOwnerMatch {
    return (id: string, text: string) => {
      const indexed = getIndexedItem(db, projectId, id);
      if (!indexed || indexed.deleted) return "unknown";
      if (indexed.fileRel !== relPath) return "other_file";
      if (indexed.text === text) return "owner";
      if (indexed.kind === "wish" && stripWishSourceLink(text) === indexed.text) return "owner";
      return "text_mismatch";
    };
  }

  function resolveWritableFile(
    projectId: string,
    effectiveMap: EffectiveMap,
    relPath: string,
  ): { decision: ListWriteDecision; kind: "todo" | "wish" | "timeline" } | null {
    const isAllowed = (rel: string) => registry.isFileWriteAllowed(projectId, rel);
    if (effectiveMap.todo_target.path === relPath) {
      return { decision: classifyListWrite(effectiveMap.todo_target, isAllowed), kind: "todo" };
    }
    const todoEntry = effectiveMap.todos.find((e) => e.path === relPath);
    if (todoEntry) return { decision: classifyListWrite(todoEntry, isAllowed), kind: "todo" };
    if (effectiveMap.wishes.path === relPath) {
      return { decision: classifyListWrite(effectiveMap.wishes, isAllowed), kind: "wish" };
    }
    if (effectiveMap.timeline.path === relPath) {
      return { decision: classifyListWrite(effectiveMap.timeline, isAllowed), kind: "timeline" };
    }
    return null;
  }

  // Runs inside the project lock: adopts all writable mapped to-do files for a project using index-based owner matching.
  function adoptProjectTodosUnlocked(
    projectId: string,
    projectRoot: string,
    effectiveMap: EffectiveMap,
    allowedRoots: readonly string[],
  ): Set<string> {
    const knownIds = getProjectKnownIds(db, projectId);
    const otherFileIds = new Set<string>();
    const isAllowed = (rel: string) => registry.isFileWriteAllowed(projectId, rel);
    const seen = new Set<string>();
    const entries = [effectiveMap.todo_target, ...effectiveMap.todos];
    for (const entry of entries) {
      const decision = classifyListWrite(entry, isAllowed);
      if (!decision.readable || !decision.absPath || seen.has(decision.absPath)) continue;
      seen.add(decision.absPath);
      if (!decision.writable) {
        try {
          const ro = readTodos(decision.absPath);
          if (ro) {
            for (const task of parseTodoLines(ro.text).tasks) {
              if (task.marker?.id) {
                knownIds.add(task.marker.id);
                otherFileIds.add(task.marker.id);
              }
            }
          }
        } catch {
          // Ignore unreadable read-only siblings.
        }
        continue;
      }
      try {
        const adopted = adoptTodoFile({
          projectRoot,
          projectId,
          allowedRoots,
          relPath: decision.relPath,
          absPath: decision.absPath,
          policy: decision.policy,
          homeDir,
          hasOpenEditSession: options.hasOpenTodoSession,
          existingIds: knownIds,
          otherFileIds,
          isIndexedOwner: ownerMatcherFor(projectId, decision.relPath),
        });
        const text = adopted.content;
        if (text) {
          for (const task of parseTodoLines(text).tasks) {
            if (task.marker?.id) {
              knownIds.add(task.marker.id);
              otherFileIds.add(task.marker.id);
            }
          }
        }
      } catch {
        // An unparseable sibling never blocks other files in the project.
      }
    }
    return knownIds;
  }

  // Runs inside the project lock: adopts the project's writable wishes file (if any) alongside to-dos.
  function adoptProjectWishesUnlocked(
    projectId: string,
    projectRoot: string,
    effectiveMap: EffectiveMap,
    allowedRoots: readonly string[],
    knownIds: Set<string>,
    otherFileIds: Set<string>,
  ): Set<string> {
    const isAllowed = (rel: string) => registry.isFileWriteAllowed(projectId, rel);
    const decision = classifyListWrite(effectiveMap.wishes, isAllowed);
    if (!decision.readable || !decision.absPath) return knownIds;
    if (!decision.writable) {
      try {
        const md = readText(decision.absPath);
        if (md) {
          for (const section of parseWishes(md).sections) {
            for (const wish of section.wishes) {
              if (!wish.id.startsWith("wish-") && !wish.id.startsWith("wish:")) {
                knownIds.add(wish.id);
                otherFileIds.add(wish.id);
              }
            }
          }
        }
      } catch {
        // Ignore unreadable read-only wishes file.
      }
      return knownIds;
    }
    try {
      const adopted = adoptWishFile({
        projectRoot,
        projectId,
        allowedRoots,
        relPath: decision.relPath,
        absPath: decision.absPath,
        policy: decision.policy,
        homeDir,
        hasOpenEditSession: () => Boolean(options.hasOpenWishSession?.(projectRoot)),
        existingIds: knownIds,
        otherFileIds,
        isIndexedOwner: ownerMatcherFor(projectId, decision.relPath),
      });
      if (adopted.content) {
        for (const section of parseWishes(adopted.content).sections) {
          for (const wish of section.wishes) {
            if (!wish.id.startsWith("wish-") && !wish.id.startsWith("wish:")) {
              knownIds.add(wish.id);
              otherFileIds.add(wish.id);
            }
          }
        }
      }
    } catch {
      // Unparseable wishes file never blocks other project files.
    }
    return knownIds;
  }

  // Runs inside the project lock: adopts all writable mapped to-do files AND the wishes file.
  function adoptProjectFilesUnlocked(
    projectId: string,
    projectRoot: string,
    effectiveMap: EffectiveMap,
    allowedRoots: readonly string[],
  ): Set<string> {
    const todoFileIds = new Set<string>();
    const knownIds = getProjectKnownIds(db, projectId);
    const isAllowed = (rel: string) => registry.isFileWriteAllowed(projectId, rel);
    const seen = new Set<string>();
    for (const entry of [effectiveMap.todo_target, ...effectiveMap.todos]) {
      const decision = classifyListWrite(entry, isAllowed);
      if (!decision.readable || !decision.absPath || seen.has(decision.absPath)) continue;
      seen.add(decision.absPath);
      if (!decision.writable) {
        try {
          const ro = readTodos(decision.absPath);
          if (ro) {
            for (const task of parseTodoLines(ro.text).tasks) {
              if (task.marker?.id) {
                knownIds.add(task.marker.id);
                todoFileIds.add(task.marker.id);
              }
            }
          }
        } catch {
          // Ignore unreadable read-only siblings.
        }
        continue;
      }
      try {
        const adopted = adoptTodoFile({
          projectRoot,
          projectId,
          allowedRoots,
          relPath: decision.relPath,
          absPath: decision.absPath,
          policy: decision.policy,
          homeDir,
          hasOpenEditSession: options.hasOpenTodoSession,
          existingIds: knownIds,
          otherFileIds: todoFileIds,
          isIndexedOwner: ownerMatcherFor(projectId, decision.relPath),
        });
        if (adopted.content) {
          for (const task of parseTodoLines(adopted.content).tasks) {
            if (task.marker?.id) {
              knownIds.add(task.marker.id);
              todoFileIds.add(task.marker.id);
            }
          }
        }
      } catch {
        // An unparseable sibling never blocks other files in the project.
      }
    }
    return adoptProjectWishesUnlocked(projectId, projectRoot, effectiveMap, allowedRoots, knownIds, todoFileIds);
  }

  // Applies a previously stored event (used both immediately after storing and by the sweeper on crash replay / deferral retry).
  function applyStoredEventUnlocked(
    projectId: string,
    projectRoot: string,
    effectiveMap: EffectiveMap,
    allowedRoots: readonly string[],
    stored: StoredEvent,
    pendingItemIds?: ReadonlySet<string>,
    pendingRemoveIds?: ReadonlySet<string>,
    pendingClearTimeline?: boolean,
  ): WriteItemResult[] {
    const canonicalRoot = canonicalizePath(projectRoot, homeDir);
    const itemsToApply = stored.items.filter((item) => !pendingItemIds || pendingItemIds.has(item.id));
    const removesToApply = (stored.removeIds ?? []).filter((id) => !pendingRemoveIds || pendingRemoveIds.has(id));
    const results: WriteItemResult[] = [];
    const ts = new Date(now()).toISOString();
    const logEvents: ActivityEvent[] = [];

    // Group items and removals by target file.
    const itemsByFile = new Map<string, LogItem[]>();
    const sourceOccurredMs = Date.parse(stored.source.occurredAt);
    for (const item of itemsToApply) {
      const srcId = sourceIdOf(stored.source);
      if (
        stored.source.kind !== "app" &&
        isItemTombstoned(db, projectId, stored.source.kind, srcId, item.kind, item.id, "quote" in item ? item.quote : null)
      ) {
        results.push({ itemId: item.id, kind: item.kind, file: item.file, status: "skipped", reason: "tombstoned" });
        logEvents.push({
          v: 1,
          eventId: randomUUID(),
          type: "skipped",
          ts,
          storedEventId: stored.eventId,
          source: stored.source,
          itemId: item.id,
          kind: item.kind,
          file: item.file,
          reason: "tombstoned",
        });
        continue;
      }
      // Enforce §3 ordering check on apply and sweeper replay: drop status changes older than the item's last status change.
      if (stored.source.kind !== "app" && (item.kind === "wish.status" || item.kind === "todo.done")) {
        // On meeting resync/re-extract, ignore the meeting's own earlier events (§2).
        const lastTs =
          stored.source.kind === "meeting"
            ? getLastStatusTsExcludingSource(db, projectId, item.id, stored.source.kind, srcId)
            : (() => {
                const indexed = getIndexedItem(db, projectId, item.id);
                return indexed?.lastStatusTs ? Date.parse(indexed.lastStatusTs) : NaN;
              })();
        if (Number.isFinite(lastTs) && Number.isFinite(sourceOccurredMs) && sourceOccurredMs < lastTs) {
          results.push({ itemId: item.id, kind: item.kind, file: item.file, status: "skipped", reason: "older_than_last_status" });
          logEvents.push({
            v: 1,
            eventId: randomUUID(),
            type: "skipped",
            ts,
            storedEventId: stored.eventId,
            source: stored.source,
            itemId: item.id,
            kind: item.kind,
            file: item.file,
            reason: "older_than_last_status",
          });
          continue;
        }
      }
      const list = itemsByFile.get(item.file) ?? [];
      list.push(item);
      itemsByFile.set(item.file, list);
    }

    const removesByFile = new Map<string, { itemId: string; expectedText: string; expectedStatus?: string | null }[]>();
    const storedSourceId = sourceIdOf(stored.source);
    for (const remId of removesToApply) {
      const indexed = getIndexedItem(db, projectId, remId);
      if (!indexed || indexed.deleted) {
        logEvents.push({
          v: 1,
          eventId: randomUUID(),
          type: "skipped",
          ts,
          storedEventId: stored.eventId,
          source: stored.source,
          itemId: remId,
          reason: "already_removed",
        });
        continue;
      }
      // Never remove an item unless solely owned by this source (created by it and never modified by another source/app).
      if (!isItemSolelyOwnedBySource(db, projectId, remId, stored.source.kind, storedSourceId)) {
        logEvents.push({
          v: 1,
          eventId: randomUUID(),
          type: "skipped",
          ts,
          storedEventId: stored.eventId,
          source: stored.source,
          itemId: remId,
          file: indexed.fileRel,
          reason: "edited_by_user",
        });
        continue;
      }
      const list = removesByFile.get(indexed.fileRel) ?? [];
      list.push({ itemId: remId, expectedText: indexed.text, expectedStatus: indexed.status });
      removesByFile.set(indexed.fileRel, list);
    }

    const shouldClearTimeline = Boolean(stored.clearTimeline && (pendingClearTimeline === undefined || pendingClearTimeline));
    const allFiles = new Set<string>([...itemsByFile.keys(), ...removesByFile.keys()]);
    if (shouldClearTimeline && effectiveMap.timeline.valid) {
      allFiles.add(effectiveMap.timeline.path);
    }
    const openTodoEditor = stored.source.kind !== "app" && Boolean(options.hasOpenTodoSession?.());
    const openWishEditor = stored.source.kind !== "app" && Boolean(options.hasOpenWishSession?.(canonicalRoot));

    for (const relPath of allFiles) {
      const fileItems = itemsByFile.get(relPath) ?? [];
      const fileRemoves = removesByFile.get(relPath) ?? [];
      const resolved = resolveWritableFile(projectId, effectiveMap, relPath);
      if (!resolved || !resolved.decision.writable) {
        const reason = resolved ? (resolved.decision.writable ? "unknown" : resolved.decision.reason) : "unmapped_file";
        for (const item of fileItems) {
          results.push({ itemId: item.id, kind: item.kind, file: relPath, status: "skipped", reason });
          logEvents.push({
            v: 1,
            eventId: randomUUID(),
            type: "skipped",
            ts,
            storedEventId: stored.eventId,
            source: stored.source,
            itemId: item.id,
            kind: item.kind,
            file: relPath,
            reason,
          });
        }
        for (const rem of fileRemoves) {
          logEvents.push({
            v: 1,
            eventId: randomUUID(),
            type: "skipped",
            ts,
            storedEventId: stored.eventId,
            source: stored.source,
            itemId: rem.itemId,
            file: relPath,
            reason,
          });
        }
        if (shouldClearTimeline && relPath === effectiveMap.timeline.path) {
          results.push({ itemId: TIMELINE_CLEAR_SENTINEL, kind: "progress.add", file: relPath, status: "skipped", reason });
          logEvents.push({
            v: 1,
            eventId: randomUUID(),
            type: "skipped",
            ts,
            storedEventId: stored.eventId,
            source: stored.source,
            itemId: TIMELINE_CLEAR_SENTINEL,
            kind: "progress.add",
            file: relPath,
            reason,
          });
        }
        continue;
      }

      const { decision, kind } = resolved;
      if ((kind === "todo" && openTodoEditor) || (kind === "wish" && openWishEditor)) {
        for (const item of fileItems) {
          results.push({ itemId: item.id, kind: item.kind, file: relPath, status: "deferred", reason: "open_editor" });
        }
        continue;
      }

      const absPath = decision.absPath;
      const skipAllForFile = (reason: string) => {
        for (const item of fileItems) {
          results.push({ itemId: item.id, kind: item.kind, file: relPath, status: "skipped", reason });
          logEvents.push({
            v: 1,
            eventId: randomUUID(),
            type: "skipped",
            ts,
            storedEventId: stored.eventId,
            source: stored.source,
            itemId: item.id,
            kind: item.kind,
            file: relPath,
            reason,
          });
        }
        for (const rem of fileRemoves) {
          logEvents.push({
            v: 1,
            eventId: randomUUID(),
            type: "skipped",
            ts,
            storedEventId: stored.eventId,
            source: stored.source,
            itemId: rem.itemId,
            file: relPath,
            reason,
          });
        }
        if (shouldClearTimeline && relPath === effectiveMap.timeline.path) {
          results.push({ itemId: TIMELINE_CLEAR_SENTINEL, kind: "progress.add", file: relPath, status: "skipped", reason });
          logEvents.push({
            v: 1,
            eventId: randomUUID(),
            type: "skipped",
            ts,
            storedEventId: stored.eventId,
            source: stored.source,
            itemId: TIMELINE_CLEAR_SENTINEL,
            kind: "progress.add",
            file: relPath,
            reason,
          });
        }
      };

      if (inspectPathSegments(canonicalRoot, relPath) !== "ok") {
        skipAllForFile("unsafe_path");
        continue;
      }

      let currentText: string | undefined;
      if (kind === "todo") {
        try {
          const strict = readTodos(absPath);
          if (strict && !strict.editable) {
            skipAllForFile("uneditable");
            continue;
          }
          currentText = strict?.text;
        } catch (error) {
          const reason = error instanceof TodosTooLargeError ? "too_large" : "unreadable";
          skipAllForFile(reason);
          continue;
        }
      } else {
        currentText = readText(absPath);
      }

      const pureResult =
        kind === "todo"
          ? applyItemsToTodoFile(currentText ?? "", fileItems, { source: stored.source, removeIds: fileRemoves })
          : kind === "wish"
            ? applyItemsToWishFile(currentText ?? "", fileItems, { source: stored.source, removeIds: fileRemoves })
            : applyItemsToTimelineFile(currentText ?? "", fileItems, {
                source: stored.source,
                clearBlock: shouldClearTimeline,
                expectedBlockHash: stored.expectedTimelineHash,
              });

      if (pureResult.changed) {
        const tempName = atomicTempName();
        const requireIgnored = decision.policy === "pa_folder";
        if (requireIgnored) {
          const paDir = ensurePersonalAssistantDir(canonicalRoot, projectId, allowedRoots, homeDir);
          ensureDirGitIgnored(absPath, tempName, paDir);
          backupToPaHistory(canonicalRoot, projectId, allowedRoots, [absPath], homeDir);
        } else if (currentText !== undefined) {
          backupFiles([absPath], backupDir, canonicalRoot, allowedRoots);
        }
        atomicWrite(absPath, pureResult.content, {
          tempName,
          expected: currentText ?? null,
          beforeWrite: requireIgnored ? assertGitIgnored : undefined,
          validate: () => {
            if (inspectPathSegments(canonicalRoot, relPath) !== "ok") throw new PathSafetyError("Target path changed");
            if (resolveSafePath(absPath, canonicalRoot, allowedRoots, homeDir) !== absPath) {
              throw new PathSafetyError("Target path redirected");
            }
            if (requireIgnored) assertGitIgnored(absPath);
          },
        });
      }

      const changesById = new Map((pureResult.changed && (kind === "todo" || kind === "wish")
        ? workChanges(kind, currentText ?? "", pureResult.content) : []).map(row => [row.itemId, row]));
      // Prefer the explicit operation for each saved field, even when an add precedes it.
      const owner = new Map<string, WriteItemResult | false>();
      for (const res of pureResult.results) {
        if (res.status !== "applied") continue;
        const field = res.kind === "wish.detail" ? "details"
          : res.kind === "wish.status" || res.kind === "todo.done" ? "status" : "*";
        const key = res.itemId + "\0" + field;
        owner.set(key, owner.has(key) ? false : res);
      }
      for (const res of pureResult.results) {
        const resFile = res.file || relPath;
        results.push({ ...res, file: resFile });
        if (res.status === "applied") {
          const row = changesById.get(res.itemId);
          const changes = row?.changes.filter(c =>
            (owner.get(res.itemId + "\0" + c.field) ?? owner.get(res.itemId + "\0*")) === res);
          const status = changes?.find(c => c.field === "status");
          if (status && res.previousStatus) status.before = res.previousStatus;
          logEvents.push({
            changes: changes?.length ? changes : undefined,
            relatedWishIds: changes?.some(c => c.field === "links" || c.field === "coverage") ? row?.relatedWishIds : undefined,
            v: 1,
            eventId: randomUUID(),
            type: "applied",
            ts,
            storedEventId: stored.eventId,
            source: stored.source,
            itemId: res.itemId,
            kind: res.kind,
            file: resFile,
            text: res.text,
            status: res.itemStatus,
          });
        } else if (res.status === "skipped") {
          logEvents.push({
            v: 1,
            eventId: randomUUID(),
            type: "skipped",
            ts,
            storedEventId: stored.eventId,
            source: stored.source,
            itemId: res.itemId,
            kind: res.kind,
            file: resFile,
            reason: res.reason ?? "skipped",
          });
        }
      }
      for (const remId of pureResult.removedIds ?? []) {
        logEvents.push({
          v: 1,
          eventId: randomUUID(),
          type: "undone",
          ts,
          targetEventId: stored.eventId,
          source: stored.source,
          itemId: remId,
          itemKind: kind,
          changes: changesById.get(remId)?.changes,
          relatedWishIds: changesById.get(remId)?.relatedWishIds,
          text: changesById.get(remId)?.text,
          file: relPath,
          reason: "replaced_on_reextract",
        });
      }
      for (const skippedId of pureResult.skippedRemoveIds ?? []) {
        logEvents.push({
          v: 1,
          eventId: randomUUID(),
          type: "skipped",
          ts,
          storedEventId: stored.eventId,
          source: stored.source,
          itemId: skippedId,
          file: relPath,
          reason: "edited_or_guarded",
        });
      }
    }

    if (logEvents.length > 0) {
      appendLogEvents(canonicalRoot, projectId, allowedRoots, logEvents, homeDir);
      indexLogEvents(db, projectId, logEvents, now());
    }
    return results;
  }

  // Store-then-apply assuming the caller already holds `locks.withProject(projectId)`.
  function storeAndApplyUnlocked(params: {
    projectId: string;
    canonicalRoot: string;
    effectiveMap: EffectiveMap;
    allowedRoots: readonly string[];
    source: SourceRef;
    items: readonly LogItem[];
    removeIds?: readonly string[];
    clearTimeline?: boolean;
    expectedTimelineHash?: string | null;
    adopt?: boolean;
    onStored?: (storedEventId: string) => void;
  }): { storedEventId: string; results: WriteItemResult[] } {
    if (params.adopt !== false) {
      adoptProjectFilesUnlocked(params.projectId, params.canonicalRoot, params.effectiveMap, params.allowedRoots);
    }
    const ts = new Date(now()).toISOString();
    const storedEvent: StoredEvent = {
      v: 1,
      eventId: randomUUID(),
      type: "stored",
      ts,
      source: params.source,
      items: [...params.items],
      ...(params.removeIds && params.removeIds.length > 0 ? { removeIds: [...params.removeIds] } : {}),
      ...(params.clearTimeline ? { clearTimeline: true } : {}),
      ...(params.expectedTimelineHash !== undefined ? { expectedTimelineHash: params.expectedTimelineHash } : {}),
    };
    appendLogEvents(params.canonicalRoot, params.projectId, params.allowedRoots, [storedEvent], homeDir);
    indexLogEvents(db, params.projectId, [storedEvent], now());
    params.onStored?.(storedEvent.eventId);
    const results = applyStoredEventUnlocked(
      params.projectId,
      params.canonicalRoot,
      params.effectiveMap,
      params.allowedRoots,
      storedEvent,
    );
    return { storedEventId: storedEvent.eventId, results };
  }

  // Settles any pending stored events for a rerouted source so the sweeper cannot resurrect old-project items.
  function retirePendingSourceEventsUnlocked(params: {
    projectId: string;
    canonicalRoot: string;
    allowedRoots: readonly string[];
    sourceKind: "meeting" | "thread";
    sourceId: string;
    reason: string;
  }): void {
    const pending = listPendingStoredEvents(db, params.projectId).filter(
      (entry) => entry.event.source.kind === params.sourceKind && sourceIdOf(entry.event.source) === params.sourceId,
    );
    if (pending.length === 0) return;
    const ts = new Date(now()).toISOString();
    const events: ActivityEvent[] = [];
    for (const entry of pending) {
      for (const itemId of entry.pendingItemIds) {
        events.push({
          v: 1,
          eventId: randomUUID(),
          type: "skipped",
          ts,
          storedEventId: entry.event.eventId,
          source: entry.event.source,
          itemId,
          reason: params.reason,
        });
      }
      for (const remId of entry.pendingRemoveIds) {
        events.push({
          v: 1,
          eventId: randomUUID(),
          type: "skipped",
          ts,
          storedEventId: entry.event.eventId,
          source: entry.event.source,
          itemId: remId,
          reason: params.reason,
        });
      }
      if (entry.pendingClearTimeline) {
        events.push({
          v: 1,
          eventId: randomUUID(),
          type: "skipped",
          ts,
          storedEventId: entry.event.eventId,
          source: entry.event.source,
          itemId: TIMELINE_CLEAR_SENTINEL,
          reason: params.reason,
        });
      }
    }
    if (events.length > 0) {
      try {
        appendLogEvents(params.canonicalRoot, params.projectId, params.allowedRoots, events, homeDir);
      } catch {
        // Best-effort log append during reroute/merge teardown.
      }
      indexLogEvents(db, params.projectId, events, now());
    }
  }

  // Logs pre-store skipped items (e.g. quote check or ordering check rejections) under an already-held project lock.
  function logSkippedEventsUnlocked(params: {
    projectId: string;
    canonicalRoot: string;
    allowedRoots: readonly string[];
    events: readonly { source: SourceRef; itemId?: string; kind?: string; file?: string; reason: string }[];
  }): void {
    if (params.events.length === 0) return;
    const ts = new Date(now()).toISOString();
    const logEvents: ActivityEvent[] = params.events.map((e) => ({
      v: 1,
      eventId: randomUUID(),
      type: "skipped",
      ts,
      source: e.source,
      ...(e.itemId ? { itemId: e.itemId } : {}),
      ...(e.kind ? { kind: e.kind } : {}),
      ...(e.file ? { file: e.file } : {}),
      reason: e.reason,
    }));
    appendLogEvents(params.canonicalRoot, params.projectId, params.allowedRoots, logEvents, homeDir);
    indexLogEvents(db, params.projectId, logEvents, now());
  }

  // Store-then-apply under the project lock: writes `stored` event BEFORE touching any file (Rule 3).
  async function storeAndApply(params: {
    projectId: string;
    source: SourceRef;
    items: readonly LogItem[];
    removeIds?: readonly string[];
    adopt?: boolean;
  }): Promise<{ storedEventId: string; results: WriteItemResult[] }> {
    return locks.withProject(params.projectId, () => {
      const map = registry.effectiveMap(params.projectId, true);
      if (!map) throw new PathSafetyError("Unknown project");
      if (map.configError) throw new PathSafetyError(map.configError);
      const allowedRoots = options.allowedRoots();
      const canonicalRoot = canonicalizePath(map.root, homeDir);
      return storeAndApplyUnlocked({
        projectId: params.projectId,
        canonicalRoot,
        effectiveMap: map,
        allowedRoots,
        source: params.source,
        items: params.items,
        removeIds: params.removeIds,
        adopt: params.adopt,
      });
    });
  }

  // Cross-file removal of a source's unedited items by ID through the SQLite index (Rule 1 & Rule 4).
  async function removeSourceTodoItems(params: {
    projectId: string;
    projectRoot: string;
    sourceKind: "meeting" | "thread";
    sourceId: string;
    keepPaths?: readonly string[];
    backupDir?: string;
  }): Promise<{ removedIds: string[]; skippedIds: string[]; createdBackups: OwnedBackup[] }> {
    return locks.withProject(params.projectId, () => {
      const owned = listOwnedItemsForSource(db, params.projectId, params.sourceKind, params.sourceId, "todo");
      const removedIds: string[] = [];
      const skippedIds: string[] = [];
      const createdBackups: OwnedBackup[] = [];
      if (owned.length === 0) return { removedIds, skippedIds, createdBackups };
      const map = registry.effectiveMap(params.projectId, true);
      const allowedRoots = options.allowedRoots();
      const canonicalRoot = canonicalizePath(params.projectRoot, homeDir);
      const byFile = new Map<string, IndexedItem[]>();
      for (const item of owned) {
        const list = byFile.get(item.fileRel) ?? [];
        list.push(item);
        byFile.set(item.fileRel, list);
      }
      const keepSet = new Set(params.keepPaths ?? []);
      const ts = new Date(now()).toISOString();
      const logEvents: ActivityEvent[] = [];
      for (const [fileRel, items] of byFile) {
        const candidate = join(canonicalRoot, fileRel);
        if (keepSet.has(candidate)) continue;
        const resolved = map ? resolveWritableFile(params.projectId, map, fileRel) : null;
        if (!resolved || !resolved.decision.writable) {
          for (const item of items) skippedIds.push(item.itemId);
          continue;
        }
        const absPath = resolved.decision.absPath;
        if (keepSet.has(absPath)) continue;
        if (inspectPathSegments(canonicalRoot, fileRel) !== "ok") {
          for (const item of items) skippedIds.push(item.itemId);
          continue;
        }
        try {
          const strict = readTodos(absPath);
          if (!strict || !strict.editable) {
            for (const item of items) skippedIds.push(item.itemId);
            continue;
          }
          const parsed = parseTodoLines(strict.text, "Todos file");
          const lines = [...parsed.lines];
          const newline = strict.text.includes("\r\n") ? "\r\n" : "\n";
          const removeIndexes: number[] = [];
          const indexToItem = new Map<number, IndexedItem>();
          for (const item of items) {
            // Rule 1: require unique ID in file BEFORE checking text & status, and verify sole ownership.
            const idMatches = parsed.tasks.filter((t) => t.marker?.id === item.itemId);
            const only = idMatches.length === 1 ? idMatches[0] : undefined;
            if (
              only &&
              isItemSolelyOwnedBySource(db, params.projectId, item.itemId, params.sourceKind, params.sourceId) &&
              only.text === item.text &&
              (item.status === null || (only.done ? "done" : "open") === item.status)
            ) {
              removeIndexes.push(only.index);
              indexToItem.set(only.index, item);
            } else {
              skippedIds.push(item.itemId);
            }
          }
          if (removeIndexes.length === 0) continue;
          const removedSet = safeRemoveTodoLines(lines, removeIndexes, newline);
          let next = lines.join("");
          if (strict.text.startsWith("\uFEFF") && next && !next.startsWith("\uFEFF")) next = `\uFEFF${next}`;
          if (next === strict.text) {
            for (const item of items) skippedIds.push(item.itemId);
            continue;
          }
          const requireIgnored = resolved.decision.policy === "pa_folder";
          if (requireIgnored) {
            const backed = backupToPaHistory(canonicalRoot, params.projectId, allowedRoots, [absPath], homeDir);
            const sourceHash = Bun.CryptoHasher.hash("sha256", strict.text, "hex");
            if (next === "") createdBackups.push(...backed.filter((b) => b.sha256 === sourceHash));
          } else if (params.backupDir ?? backupDir) {
            backupFiles([absPath], params.backupDir ?? backupDir, canonicalRoot, allowedRoots);
          }
          atomicWrite(absPath, next, {
            expected: strict.text,
            beforeWrite: requireIgnored ? assertGitIgnored : undefined,
            validate: () => {
              if (inspectPathSegments(canonicalRoot, fileRel) !== "ok") throw new PathSafetyError("Target path changed");
              if (resolveSafePath(absPath, canonicalRoot, allowedRoots, homeDir) !== absPath) {
                throw new PathSafetyError("Target path redirected");
              }
              if (requireIgnored) assertGitIgnored(absPath);
            },
          });
          const removed = new Map(workChanges("todo", strict.text, next).map(row => [row.itemId, row]));
          for (const [idx, item] of indexToItem) {
            if (removedSet.has(idx)) {
              removedIds.push(item.itemId);
              logEvents.push({
                v: 1,
                eventId: randomUUID(),
                type: "undone",
                ts,
                source:
                  params.sourceKind === "meeting"
                    ? { kind: "meeting", noteId: Number(params.sourceId), occurredAt: ts }
                    : { kind: "thread", threadId: params.sourceId, occurredAt: ts },
                itemId: item.itemId,
                itemKind: item.kind,
                changes: removed.get(item.itemId)?.changes,
                relatedWishIds: removed.get(item.itemId)?.relatedWishIds,
                text: item.text,
                file: fileRel,
                reason: "source_removed",
              });
            } else {
              skippedIds.push(item.itemId);
            }
          }
        } catch {
          for (const item of items) skippedIds.push(item.itemId);
        }
      }
      if (logEvents.length > 0) {
        try {
          appendLogEvents(canonicalRoot, params.projectId, allowedRoots, logEvents, homeDir);
        } catch {
          // Best-effort log append if project is being torn down during merge cleanup.
        }
        indexLogEvents(db, params.projectId, logEvents, now());
      }
      return { removedIds, skippedIds, createdBackups };
    });
  }

  // Read-only reconciliation of unsettled `app` stored events (recovers crashes between atomicWrite and `applied` without ever mutating disk).
  function reconcilePendingAppEventsUnlocked(
    projectId: string,
    canonicalRoot: string,
    effectiveMap: EffectiveMap,
    allowedRoots: readonly string[],
  ): number {
    const pendingApp = listPendingAppStoredEvents(db, projectId);
    if (pendingApp.length === 0) return 0;
    const ts = new Date(now()).toISOString();
    const events: ActivityEvent[] = [];
    for (const entry of pendingApp) {
      for (const item of entry.event.items) {
        if (!entry.pendingItemIds.has(item.id)) continue;
        const resolved = resolveWritableFile(projectId, effectiveMap, item.file);
        let committed = false;
        let observedText: string | undefined;
        let observedStatus: string | undefined;
        if (resolved?.decision.readable && resolved.decision.absPath && resolved.kind === "todo") {
          try {
            const file = readTodos(resolved.decision.absPath);
            if (file) {
              const tasks = parseTodoLines(file.text, "Todos file").tasks;
              const match = tasks.find((t) => t.marker?.id === item.id);
              if (item.kind === "todo.add" && match && (item.noteId === undefined || match.marker?.noteId === item.noteId)) {
                committed = true;
                observedText = match.text;
                observedStatus = match.done ? "done" : "open";
              } else if (item.kind === "todo.set" && match) {
                const textOk = item.text === undefined || match.text === item.text;
                const doneOk = item.done === undefined || match.done === item.done;
                if (textOk && doneOk) {
                  committed = true;
                  observedText = match.text;
                  observedStatus = match.done ? "done" : "open";
                }
              } else if (item.kind === "todo.delete") {
                const existed = getIndexedItem(db, projectId, item.id);
                if (existed && !match) {
                  committed = true;
                  observedText = item.text;
                }
              }
            }
          } catch {
            committed = false;
          }
        }
        if (committed) {
          events.push({
            v: 1,
            eventId: randomUUID(),
            type: "applied",
            ts,
            storedEventId: entry.event.eventId,
            source: entry.event.source,
            itemId: item.id,
            kind: item.kind,
            file: item.file,
            text: observedText,
            ...(observedStatus ? { status: observedStatus } : {}),
          });
        } else {
          events.push({
            v: 1,
            eventId: randomUUID(),
            type: "skipped",
            ts,
            storedEventId: entry.event.eventId,
            source: entry.event.source,
            itemId: item.id,
            kind: item.kind,
            file: item.file,
            reason: "aborted_before_commit",
          });
        }
      }
    }
    if (events.length > 0) {
      appendLogEvents(canonicalRoot, projectId, allowedRoots, events, homeDir);
      indexLogEvents(db, projectId, events, now());
    }
    return pendingApp.length;
  }

  // Sweeper: syncs any unindexed JSONL events into SQLite first, reconciles committed app writes read-only, then replays pending pipeline events.
  async function sweepProject(projectId: string): Promise<{ processedEvents: number; appliedCount: number; deferredCount: number }> {
    return locks.withProject(projectId, () => {
      const map = registry.effectiveMap(projectId, true);
      if (!map || map.configError) return { processedEvents: 0, appliedCount: 0, deferredCount: 0 };
      const allowedRoots = options.allowedRoots();
      const canonicalRoot = canonicalizePath(map.root, homeDir);
      syncProjectLogToIndex(db, projectId, canonicalRoot, allowedRoots, homeDir, now());
      const reconciledApp = reconcilePendingAppEventsUnlocked(projectId, canonicalRoot, map, allowedRoots);
      const pending = listPendingStoredEvents(db, projectId);
      if (pending.length === 0) return { processedEvents: reconciledApp, appliedCount: 0, deferredCount: 0 };
      let appliedCount = 0;
      let deferredCount = 0;
      for (const entry of pending) {
        const res = applyStoredEventUnlocked(
          projectId,
          canonicalRoot,
          map,
          allowedRoots,
          entry.event,
          entry.pendingItemIds,
          entry.pendingRemoveIds,
          entry.pendingClearTimeline,
        );
        for (const r of res) {
          if (r.status === "applied") appliedCount++;
          else if (r.status === "deferred") deferredCount++;
        }
      }
      return { processedEvents: pending.length + reconciledApp, appliedCount, deferredCount };
    });
  }

  async function sweepAll(): Promise<{ projects: number; appliedCount: number; deferredCount: number }> {
    const entries = registry.list();
    let appliedCount = 0;
    let deferredCount = 0;
    let projects = 0;
    for (const entry of entries) {
      const res = await sweepProject(entry.id);
      if (res.processedEvents > 0) {
        projects++;
        appliedCount += res.appliedCount;
        deferredCount += res.deferredCount;
      }
    }
    return { projects, appliedCount, deferredCount };
  }

  return {
    locks,
    ownerMatcherFor,
    adoptProjectTodosUnlocked,
    adoptProjectWishesUnlocked,
    adoptProjectFilesUnlocked,
    applyStoredEventUnlocked,
    storeAndApply,
    storeAndApplyUnlocked,
    logSkippedEventsUnlocked,
    retirePendingSourceEventsUnlocked,
    removeSourceTodoItems,
    sweepProject,
    sweepAll,
  };
}

export type ProjectWriter = ReturnType<typeof createProjectWriter>;
