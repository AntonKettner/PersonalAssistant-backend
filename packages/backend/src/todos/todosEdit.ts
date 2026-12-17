import { type TodoEdit, type TodoStatus, type WishCoverage } from "@pa/shared";
import { canonicalizePath } from "@pa/shared/paths";
import { workChanges, type WorkChange } from "../core/workChanges";
import { writePreAdoptionSnapshot } from "../core/fileMap";
import { cleanWaitOnName, exclusiveWaiting, formatPaMarker, generateItemId, markerCategory, markerWaiting, markerWaitOn, markerSnooze, snoozeTokenValue, spliceMarkerTokens, withMarkerTokens, withoutLegacyWaitOn } from "../core/markers";
import { atomicWrite, PathSafetyError, WriteConflictError } from "../core/safety";
import { adoptTodosText, rollbackPreAdoptionSnapshot, stampedTaskLine, type IndexedOwnerMatch } from "./adopt";
import { lineEnding, parseTodoLines, survivingBlockStructure, type ParsedTask } from "./parser";
import { editableText, MAX_BYTES, readTodos, todoItemRevision, todosRevision, todoWaitOn, type TodosFile } from "./todos";

export type { TodoEdit } from "@pa/shared";

export class TodoEditError extends Error {
  constructor(readonly code: "stale" | "unsupported") {
    super(code);
  }
}

const statusToBox = (status: TodoStatus): " " | "/" | "x" | "-" =>
  status === "done" ? "x" : status === "partly" ? "/" : status === "parked" ? "-" : " ";

const dedupeIds = (ids: readonly string[] | undefined): string[] => {
  if (!ids || ids.length === 0) return [];
  return [...new Set(ids)];
};

// A to-do is one task line; PA markers belong to the pipeline, so typed text can never start a comment.
function oneLine(text: string): string {
  const value = text.replace(/\s+/g, " ").trim();
  if (!value || value.includes("<!--")) throw new TodoEditError("unsupported");
  return value;
}

function oneLineNote(note: string): string {
  const value = note.replace(/\s+/g, " ").trim();
  if (value.includes("<!--")) throw new TodoEditError("unsupported");
  return value;
}

function resolveNextStatus(edit: { status?: TodoStatus; done?: boolean }, fallback: TodoStatus): TodoStatus {
  if (edit.status !== undefined) return edit.status;
  if (edit.done !== undefined) return edit.done ? "done" : "open";
  return fallback;
}

// Applies one edit to a todos file; the task it names must still be on its line with the same text.
export function applyTodoEdit(source: string, edit: TodoEdit): string {
  return editTodoText(source, edit).content;
}

function editTodoText(source: string, edit: TodoEdit, reservedIds?: ReadonlySet<string>): { content: string; addedId?: string; addedLine?: number } {
  // Each line keeps its own terminator, so every line the edit doesn't touch stays byte for byte.
  const newline = source.includes("\r\n") ? "\r\n" : "\n";
  let lines: string[];
  let tasks: ParsedTask[];
  try {
    ({ lines, tasks } = parseTodoLines(source, "Todos file"));
  } catch (error) {
    if (error instanceof PathSafetyError) throw new TodoEditError("unsupported");
    throw error;
  }
  const byIndex = new Map(tasks.map((item) => [item.index, item]));
  const allocateId = () => {
    const used = new Set(reservedIds);
    for (const { marker } of tasks) if (marker?.id) used.add(marker.id);
    return generateItemId(used);
  };

  if (edit.type === "add") {
    const anchor = edit.after ? byIndex.get(edit.after.line - 1) : undefined;
    if (edit.after && anchor?.text !== edit.after.current) throw new TodoEditError("stale");
    const indent = anchor?.indent ?? "";
    const status: TodoStatus = edit.status ?? "open";
    const box = statusToBox(status);
    let line = `${indent}- [${box}] ${oneLine(edit.text)}`;
    let addedId: string | undefined;
    const wishIds = dedupeIds(edit.linkedWishIds);
    const wishCoverage: WishCoverage = wishIds.length > 0 ? (edit.wishCoverage ?? "full") : "full";
    if (edit.noteId !== undefined) {
      if (!Number.isSafeInteger(edit.noteId) || edit.noteId <= 0) throw new TodoEditError("unsupported");
    }
    if (edit.noteId !== undefined || wishIds.length > 0 || edit.category) {
      addedId = allocateId();
      const extraTokens = withMarkerTokens([], { category: edit.category ?? null });
      line += ` ${formatPaMarker(addedId, { noteId: edit.noteId, wishIds, wishCoverage, extraTokens })}`;
    }
    const noteText = typeof edit.note === "string" ? oneLineNote(edit.note) : "";
    const insertedLines = noteText ? [line, `${indent}  - Note: ${noteText}`] : [line];
    const last = anchor
      ? anchor.endLine - 1
      : tasks.reduce((max, task) => Math.max(max, (task.outerEndLine ?? task.endLine) - 1), -1);
    if (last < 0) {
      const gap = !source || /(?:^|\n)\r?\n$/.test(source) ? "" : source.endsWith("\n") ? newline : newline + newline;
      return { content: `${source}${gap}${insertedLines.join(newline)}${newline}`, addedId };
    }
    if (lineEnding(lines[last] ?? "")) {
      lines.splice(last + 1, 0, ...insertedLines.map((l) => `${l}${newline}`));
    } else {
      lines.splice(last, 1, `${lines[last]}${newline}`, ...insertedLines.map((l, idx) => (idx < insertedLines.length - 1 ? `${l}${newline}` : l)));
    }
    return { content: lines.join(""), addedId, addedLine: last + 2 };
  }

  const index = edit.line - 1;
  const original = lines[index] ?? "";
  const found = byIndex.get(index);
  if (!found || found.text !== edit.current) throw new TodoEditError("stale");
  if (edit.type === "delete") {
    // Remove a sole direct `- Note:` sub-bullet alongside its task; tasks with subtasks or other children still fail structural check.
    if (
      found.noteLine !== null &&
      found.endLine === found.noteLine &&
      found.noteLine > found.line &&
      lines.slice(found.line, found.noteLine - 1).every((l) => l.trim().length === 0)
    ) {
      lines.splice(index, found.noteLine - found.line + 1);
    } else {
      lines.splice(index, 1);
    }
    return { content: lines.join("") };
  }

  const nextStatus = resolveNextStatus(edit, found.status);
  const box = statusToBox(nextStatus);
  const prevWishIds = found.marker?.wishIds ?? [];
  const nextWishIds = edit.linkedWishIds !== undefined ? dedupeIds(edit.linkedWishIds) : prevWishIds;
  const nextWishCoverage: WishCoverage =
    nextWishIds.length === 0 ? "full" : (edit.wishCoverage ?? found.marker?.wishCoverage ?? "full");
  const prevExtra = found.marker?.extraTokens ?? [];
  const tokenEdit = exclusiveWaiting(edit, markerWaiting(found.marker) ?? false);
  const nextExtra = withMarkerTokens(prevExtra, tokenEdit, !!found.marker?.noteId);
  const linksChanged =
    !Bun.deepEquals(prevWishIds, nextWishIds) || (found.marker?.wishCoverage ?? "full") !== nextWishCoverage;
  const extraChanged = !Bun.deepEquals([...prevExtra], nextExtra);

  let addedId: string | undefined;
  let nextMarkerRaw: string | null = found.marker?.raw ?? null;
  let markerChanged = false;
  if (!linksChanged && extraChanged && found.marker?.id) {
    nextMarkerRaw = spliceMarkerTokens(found.marker.raw, tokenEdit);
    markerChanged = nextMarkerRaw !== found.marker.raw;
  } else if (linksChanged || extraChanged) {
    if (found.marker?.id) {
      nextMarkerRaw = formatPaMarker(found.marker.id, {
        noteId: found.marker.noteId,
        wishIds: nextWishIds,
        wishCoverage: nextWishCoverage,
        extraTokens: nextExtra,
      });
      markerChanged = nextMarkerRaw !== found.marker.raw;
    } else if (nextWishIds.length > 0 || nextExtra.length > 0) {
      addedId = allocateId();
      nextMarkerRaw = formatPaMarker(addedId, {
        noteId: found.marker?.noteId ?? null,
        wishIds: nextWishIds,
        wishCoverage: nextWishCoverage,
        extraTokens: nextExtra,
      });
      markerChanged = true;
    }
  }

  const hasBreakContext = Boolean(found.hasHardBreak || found.hasContinuationLine);
  if (edit.text === undefined && !markerChanged) {
    if (nextStatus !== found.status) {
      lines[index] = original.replace(/^(\uFEFF?[ \t]*[-*+] )\[[ /xX-]\]/, `$1[${box}]`);
    }
  } else if (edit.text === undefined && markerChanged && nextMarkerRaw) {
    if (found.marker) {
      const at = original.lastIndexOf(found.marker.raw);
      const swapped = `${original.slice(0, at)}${nextMarkerRaw}${original.slice(at + found.marker.raw.length)}`;
      lines[index] = nextStatus === found.status ? swapped : swapped.replace(/^(\uFEFF?[ \t]*[-*+] )\[[ /xX-]\]/, `$1[${box}]`);
    } else {
      // A first marker goes on exactly as adoption would put it, and only where adoption would.
      const stamped = stampedTaskLine(lines, found, nextMarkerRaw);
      if (stamped === null) throw new TodoEditError("unsupported");
      lines[index] = nextStatus === found.status ? stamped : stamped.replace(/^(\uFEFF?[ \t]*[-*+] )\[[ /xX-]\]/, `$1[${box}]`);
    }
  } else if (edit.text !== undefined) {
    const nextText = oneLine(edit.text);
    if (nextMarkerRaw) {
      const bsMatch = hasBreakContext && /(?:^|[^\\])(?:\\\\)*\\$/.test(nextText) ? /([ \t]*\\)$/.exec(nextText) : null;
      const spaceBreak = !bsMatch && found.hasHardBreak && / {2,}$/.test(found.trailingSpaces) ? found.trailingSpaces : "";
      const body = bsMatch ? nextText.slice(0, -bsMatch[1]!.length) : nextText;
      const hardBreak = bsMatch ? bsMatch[1]! : spaceBreak;
      const sep = found.marker ? found.leadingSpaces : " ";
      lines[index] = `${found.bom}${found.indent}${found.bullet} [${box}] ${body}${sep}${nextMarkerRaw}${hardBreak}${found.ending}`;
    } else {
      const spaceBreak = found.hasHardBreak ? (/ {2,}$/.exec(found.bodyBeforeMarker)?.[0] ?? "") : "";
      lines[index] = `${found.bom}${found.indent}${found.bullet} [${box}] ${nextText}${spaceBreak}${found.ending}`;
    }
  }

  if (edit.note !== undefined) {
    const nextNote = edit.note === null ? "" : oneLineNote(edit.note);
    if (nextNote === "") {
      if (found.noteLine !== null) {
        lines.splice(found.noteLine - 1, 1);
      }
    } else if (found.noteLine !== null) {
      const prevLine = lines[found.noteLine - 1] ?? "";
      const prevEnding = lineEnding(prevLine);
      const prefixMatch = /^([ \t]*[-*+])[ \t]+Note:[ \t]+.*$/i.exec(prevLine.slice(0, prevLine.length - prevEnding.length));
      const notePrefix = prefixMatch?.[1] ?? `${found.indent}  -`;
      lines[found.noteLine - 1] = `${notePrefix} Note: ${nextNote}${prevEnding}`;
    } else {
      const insertAt = found.firstBlockEndLine;
      const prevIdx = insertAt - 1;
      const noteLineText = `${found.indent}  - Note: ${nextNote}`;
      if (prevIdx >= 0 && prevIdx < lines.length && !lineEnding(lines[prevIdx] ?? "")) {
        lines[prevIdx] = `${lines[prevIdx]}${newline}`;
        lines.splice(insertAt, 0, noteLineText);
      } else {
        lines.splice(insertAt, 0, `${noteLineText}${newline}`);
      }
    }
  }

  return { content: lines.join(""), addedId };
}

// An editor's lease lasts this long after its last sign of use, so a left-open editor stops counting as open.
const EDIT_LEASE_MS = 5 * 60_000;

// Edit sessions of the To-dos view: begin opens a lease, touch and edits renew a live one, end releases it.
export function createTodoSessions(now: () => number = Date.now) {
  const leases = new Map<string, { until: number; backedUp: Set<string> }>();
  const prune = () => {
    for (const [id, lease] of leases) if (lease.until <= now()) leases.delete(id);
  };
  return {
    begin(session: string): "ok" | "exists" {
      prune();
      if (leases.has(session)) return "exists";
      leases.set(session, { until: now() + EDIT_LEASE_MS, backedUp: new Set() });
      return "ok";
    },
    renew(session: string): boolean {
      const lease = leases.get(session);
      if (lease === undefined || lease.until <= now()) return false;
      lease.until = now() + EDIT_LEASE_MS;
      return true;
    },
    // Runs `backup` once per live session and file, so a sheet keeps one pre-edit copy per editing session.
    backupOnce(session: string, path: string, backup: () => void) {
      const lease = leases.get(session);
      if (lease?.backedUp.has(path)) return;
      backup();
      lease?.backedUp.add(path);
    },
    end(session: string) {
      leases.delete(session);
    },
    hasActive(): boolean {
      prune();
      return leases.size > 0;
    },
  };
}

export type SnapshotTask = {
  id: string | null;
  text: string;
  status: TodoStatus;
  done: boolean;
  note: string | null;
  linkedWishIds: string[];
  wishCoverage: WishCoverage;
  uniqueTextDone: boolean;
  snoozedUntil: string | null;
  waitingOnUser: boolean;
  waitingOn?: string;
  category: string | null;
};

// Bounded cache of recently served file revisions -> line-to-item snapshots and multi-file secondary texts.
export function createRevisionSnapshots(maxEntries = 128) {
  const store = new Map<string, Map<number, SnapshotTask>>();
  const secondaryTexts = new Map<string, Set<string>>();
  return {
    record(listedPath: string, revision: string, text: string) {
      try {
        const { tasks } = parseTodoLines(text, "Todos file");
        const counts = new Map<string, number>();
        for (const task of tasks) {
          const tdKey = `${task.status}\0${task.text}`;
          counts.set(tdKey, (counts.get(tdKey) ?? 0) + 1);
        }
        const byLine = new Map<number, SnapshotTask>();
        for (const task of tasks) {
          const tdKey = `${task.status}\0${task.text}`;
          byLine.set(task.line, {
            id: task.marker?.id ?? null,
            text: task.text,
            status: task.status,
            done: task.done,
            note: task.note,
            linkedWishIds: task.marker?.wishIds ?? [],
            wishCoverage: task.marker?.wishCoverage ?? "full",
            uniqueTextDone: (counts.get(tdKey) ?? 0) === 1,
            snoozedUntil: markerSnooze(task.marker),
            waitingOnUser: markerWaiting(task.marker) ?? false,
            waitingOn: todoWaitOn(task.marker, task.text),
            category: markerCategory(task.marker),
          });
        }
        const key = `${listedPath}\0${revision}`;
        store.delete(key);
        store.set(key, byLine);
        if (store.size > maxEntries) {
          const oldest = store.keys().next().value;
          if (oldest !== undefined) {
            store.delete(oldest);
            secondaryTexts.delete(oldest);
          }
        }
      } catch {
        // Ignore unparseable files.
      }
    },
    recordSecondaryTexts(primaryListedPath: string, primaryRevision: string, texts: Iterable<string>) {
      const key = `${primaryListedPath}\0${primaryRevision}`;
      const set = secondaryTexts.get(key) ?? new Set<string>();
      for (const text of texts) set.add(text);
      secondaryTexts.set(key, set);
    },
    hasSecondaryText(primaryListedPath: string, primaryRevision: string, text: string): boolean {
      return secondaryTexts.get(`${primaryListedPath}\0${primaryRevision}`)?.has(text) ?? false;
    },
    lookup(listedPath: string, revision: string, line: number): SnapshotTask | undefined {
      return store.get(`${listedPath}\0${revision}`)?.get(line);
    },
  };
}

export type RevisionSnapshots = ReturnType<typeof createRevisionSnapshots>;

const typed = (text: string) => text.replace(/\s+/g, " ").trim();

// The list the new text shows is the old list with exactly this edit, so no edit changes what another line means.
export function listsAsEdited(before: string, after: string, edit: TodoEdit, addedId?: string): boolean {
  let oldParsed: ReturnType<typeof parseTodoLines>;
  let nextParsed: ReturnType<typeof parseTodoLines>;
  try {
    [oldParsed, nextParsed] = [parseTodoLines(before, "Todos file"), parseTodoLines(after, "Todos file")];
  } catch {
    return false;
  }
  if (
    !Bun.deepEquals(oldParsed.codeBlockSignatures, nextParsed.codeBlockSignatures) ||
    !Bun.deepEquals(oldParsed.headingSignatures, nextParsed.headingSignatures)
  ) {
    return false;
  }
  if (edit.type === "delete") {
    if (survivingBlockStructure(before, new Set([edit.line])) !== survivingBlockStructure(after)) return false;
  }
  const mapRows = (parsed: ReturnType<typeof parseTodoLines>) =>
    parsed.tasks.map((task) => ({
      line: task.line,
      row: {
        status: task.status,
        done: task.done,
        indent: task.indent,
        bullet: task.bullet,
        itemId: task.marker?.id ?? null,
        noteId: task.marker?.noteId ?? null,
        wishIds: task.marker?.wishIds ?? [],
        wishCoverage: task.marker?.wishCoverage ?? "full",
        snoozedUntil: markerSnooze(task.marker),
        waitingOnUser: markerWaiting(task.marker) ?? false,
        waitingOn: markerWaitOn(task.marker) ?? null,
        category: markerCategory(task.marker),
        note: task.note,
        text: task.text,
      },
    }));
  const [old, next] = [mapRows(oldParsed), mapRows(nextParsed)];
  const expected = old.map(({ row }) => row);
  if (edit.type === "add") {
    const wishIds = dedupeIds(edit.linkedWishIds);
    const needsMarker = edit.noteId !== undefined || wishIds.length > 0 || Boolean(edit.category);
    const anchor = edit.after ? old.findIndex(({ line }) => line === edit.after!.line) : -1;
    if (edit.after && anchor < 0) return false;
    let at = anchor < 0 ? old.length : anchor + 1;
    while (anchor >= 0 && at < old.length && old[at]!.row.indent.length > old[anchor]!.row.indent.length) at++;
    const itemId = !needsMarker ? null : addedId ?? next[at]?.row.itemId;
    if (needsMarker && (!itemId || expected.some((row) => row.itemId === itemId))) return false;
    const status: TodoStatus = edit.status ?? "open";
    const note = typeof edit.note === "string" && typed(edit.note) ? typed(edit.note) : null;
    expected.splice(at, 0, {
      status,
      done: status === "done",
      indent: old[anchor]?.row.indent ?? "",
      bullet: "-",
      itemId: itemId ?? null,
      noteId: edit.noteId ?? null,
      wishIds,
      wishCoverage: wishIds.length > 0 ? (edit.wishCoverage ?? "full") : "full",
      waitingOnUser: false,
      waitingOn: null,
      snoozedUntil: null,
      category: edit.category ?? null,
      note,
      text: typed(edit.text),
    });
  } else {
    const at = old.findIndex(({ line }) => line === edit.line);
    const row = expected[at];
    if (!row) return false;
    if (edit.type === "delete") {
      expected.splice(at, 1);
    } else {
      const nextStatus = resolveNextStatus(edit, row.status);
      const nextWishIds = edit.linkedWishIds !== undefined ? dedupeIds(edit.linkedWishIds) : row.wishIds;
      const nextWishCoverage: WishCoverage =
        nextWishIds.length === 0 ? "full" : (edit.wishCoverage ?? row.wishCoverage);
      const nextSnooze = edit.snoozedUntil === undefined ? row.snoozedUntil : snoozeTokenValue(edit.snoozedUntil);
      const nextCategory = edit.category === undefined ? row.category : edit.category;
      const waits = exclusiveWaiting(edit, row.waitingOnUser);
      const nextWaitOn = waits.waitingOn === undefined ? row.waitingOn : waits.waitingOn === null ? null : cleanWaitOnName(waits.waitingOn);
      const stamps = row.itemId === null && (nextWishIds.length > 0 || nextSnooze !== null || nextCategory !== null || edit.waitingOnUser !== undefined || nextWaitOn !== null);
      const stampedId = stamps ? (addedId ?? next[at]?.row.itemId ?? null) : row.itemId;
      if (stamps && (!stampedId || expected.some((r, idx) => idx !== at && r.itemId === stampedId))) {
        return false;
      }
      const nextNote =
        edit.note === undefined
          ? row.note
          : edit.note === null || !typed(edit.note)
            ? null
            : typed(edit.note);
      expected[at] = {
        ...row,
        status: nextStatus,
        done: nextStatus === "done",
        itemId: stampedId,
        wishIds: nextWishIds,
        wishCoverage: nextWishCoverage,
        snoozedUntil: nextSnooze,
        category: nextCategory,
        waitingOnUser: waits.waitingOnUser ?? row.waitingOnUser,
        waitingOn: nextWaitOn,
        note: nextNote,
        text: edit.text === undefined ? row.text : typed(edit.text),
      };
    }
  }
  return Bun.deepEquals(expected, next.map(({ row }) => row));
}

export type TodoEditAdoptOptions = {
  projectRoot: string;
  projectId: string;
  allowedRoots: readonly string[];
  relPath: string;
  homeDir?: string;
  existingIds?: ReadonlySet<string>;
  otherFileIds?: ReadonlySet<string>;
  isIndexedOwner?: (id: string, text: string) => IndexedOwnerMatch;
  /** False leaves the file's other unmarked tasks alone, for edits that are no user change to them (a snooze). */
  adoptOthers?: boolean;
};

export type TodoEditAppliedInfo = {
  itemId: string;
  kind: "todo.add" | "todo.set" | "todo.delete" | "todo.meta" | "todo.restore";
  changes?: WorkChange["changes"];
  run?: string[];
  relatedWishIds?: string[];
  text: string;
  status?: TodoStatus;
  done?: boolean;
  noteId?: number;
};

export function todoChanges(before: string, after: string, adopt: TodoEditAdoptOptions | undefined,
  options: Parameters<typeof workChanges>[3]): TodoEditAppliedInfo[] {
  return workChanges("todo", before, after, {
    ...options,
    isIndexedOwner: (id, text) => adopt?.otherFileIds?.has(id) ? "other_file" : adopt?.isIndexedOwner?.(id, text) ?? "unknown",
  }).map(row => ({
    itemId: row.itemId, kind: `todo.${row.action}`, text: row.text, changes: row.changes, relatedWishIds: row.relatedWishIds, ...(row.run ? { run: row.run } : {}),
    ...(row.noteId ? { noteId: row.noteId } : {}),
    ...(row.status === "done" || row.status === "open" || row.status === "parked" || row.status === "partly"
      ? { status: row.status, done: row.status === "done" } : {}),
  }));
}

// Writes one edit to the todos file at `path` (listed as `listed`) if it matches `revision`, per-item revision, or recorded snapshot.
export function writeTodoEdit(
  path: string,
  listed: string,
  revision: string,
  edit: TodoEdit,
  validate: () => void,
  options?: {
    prepare?: () => void;
    beforeWrite?: (temp: string) => void;
    adopt?: TodoEditAdoptOptions;
    strictRevision?: boolean;
    snapshots?: RevisionSnapshots;
    beforeWriteLog?: (planned: TodoEditAppliedInfo) => void;
    onWriteAborted?: (planned: TodoEditAppliedInfo) => void;
    onApplied?: (info: TodoEditAppliedInfo) => void;
  },
): "ok" | "stale" | "unsupported" {
  let file: TodosFile | undefined;
  try {
    file = readTodos(path);
  } catch {
    return "unsupported";
  }
  if (file === undefined) return "stale";

  let effectiveEdit: TodoEdit = edit;
  const wholeMatch = todosRevision(listed, file.text) === revision;
  if (!wholeMatch) {
    if (options?.strictRevision) return "stale";
    if (edit.type === "set" || edit.type === "delete") {
      let resolvedLine: number | null = null;
      // 1. Check direct per-item revision hash against current tasks with a stable marker ID (unmarked tasks require whole-file revision or unique snapshot).
      try {
        const parsed = parseTodoLines(file.text, "Todos file");
        const directMatches = parsed.tasks.filter((t) => {
          if (!t.marker?.id) return false;
          return (
            t.text === edit.current &&
            todoItemRevision(listed, t.marker.id, t.status, t.text, t.note, t.marker.wishIds, t.marker.wishCoverage, markerSnooze(t.marker), markerCategory(t.marker), markerWaiting(t.marker), todoWaitOn(t.marker, t.text)) === revision
          );
        });
        if (directMatches.length === 1) resolvedLine = directMatches[0]!.line;
      } catch {
        return "stale";
      }
      // 2. Fallback: look up `(listed, revision, edit.line)` in recorded snapshots and resolve by stable marker ID (or unique text+status if unmarked).
      if (resolvedLine === null && options?.snapshots) {
        const snap = options.snapshots.lookup(listed, revision, edit.line);
        if (snap && snap.text === edit.current) {
          try {
            const parsed = parseTodoLines(file.text, "Todos file");
            const matches = snap.id
              ? parsed.tasks.filter(
                  (t) =>
                    t.marker?.id === snap.id &&
                    t.text === snap.text &&
                    t.status === snap.status &&
                    t.note === snap.note &&
                    Bun.deepEquals(t.marker.wishIds, snap.linkedWishIds) &&
                    t.marker.wishCoverage === snap.wishCoverage &&
                    markerSnooze(t.marker) === snap.snoozedUntil &&
                    markerCategory(t.marker) === snap.category && (markerWaiting(t.marker) ?? false) === !!snap.waitingOnUser &&
                    todoWaitOn(t.marker, t.text) === snap.waitingOn,
                )
              : snap.uniqueTextDone
                ? parsed.tasks.filter(
                    (t) =>
                      t.text === snap.text &&
                      t.status === snap.status &&
                      t.note === snap.note &&
                      markerSnooze(t.marker) === snap.snoozedUntil &&
                      markerCategory(t.marker) === snap.category && (markerWaiting(t.marker) ?? false) === !!snap.waitingOnUser &&
                    todoWaitOn(t.marker, t.text) === snap.waitingOn,
                  )
                : [];
            if (matches.length === 1) resolvedLine = matches[0]!.line;
          } catch {
            return "stale";
          }
        }
      }
      if (resolvedLine === null) return "stale";
      effectiveEdit = { ...edit, line: resolvedLine };
    } else {
      return "stale";
    }
  }

  if (!file.editable) return "unsupported";
  let retired = false;
  if (effectiveEdit.type === "set" && (effectiveEdit.waitingOn !== undefined || effectiveEdit.waitingOnUser !== undefined)) {
    const line = effectiveEdit.line;
    let task: ParsedTask | undefined;
    try {
      task = parseTodoLines(file.text, "Todos file").tasks.find((t) => t.line === line);
    } catch {
      // The edit itself reports a list it cannot read.
    }
    // A waiting edit retires an older `[waiting on …]` tag that leads the words; clearing Waiting for you retires it too, so it cannot revive.
    const retires = effectiveEdit.waitingOnUser !== false || effectiveEdit.waitingOn !== undefined || markerWaiting(task?.marker) === true;
    const text = withoutLegacyWaitOn(effectiveEdit.current);
    if (retires && effectiveEdit.text === undefined && text !== effectiveEdit.current) {
      effectiveEdit = { ...effectiveEdit, text };
      retired = true;
    }
    // A snooze that already ran out would bring a new wait straight back as a follow-up; a rename keeps it.
    const snooze = markerSnooze(task?.marker);
    const starts = task !== undefined && todoWaitOn(task.marker, task.text) === undefined;
    if (starts && typeof effectiveEdit.waitingOn === "string" && effectiveEdit.snoozedUntil === undefined && snooze && Date.parse(snooze) <= Date.now())
      effectiveEdit = { ...effectiveEdit, snoozedUntil: null };
  }
  let createdSnapshot: { absPath: string; canonicalRoot: string; allowedRoots: readonly string[]; homeDir?: string } | null = null;
  let loggedPlanned: TodoEditAppliedInfo | null = null;
  try {
    const needsReservedIds =
      (effectiveEdit.type === "add" && (effectiveEdit.noteId !== undefined || (effectiveEdit.linkedWishIds?.length ?? 0) > 0 || Boolean(effectiveEdit.category))) ||
      (effectiveEdit.type === "set" && ((effectiveEdit.linkedWishIds?.length ?? 0) > 0 || effectiveEdit.waitingOnUser !== undefined || typeof effectiveEdit.waitingOn === "string" || Boolean(effectiveEdit.snoozedUntil) || Boolean(effectiveEdit.category)));
    const reservedIds = needsReservedIds
      ? new Set([...(options?.adopt?.existingIds ?? []), ...(options?.adopt?.otherFileIds ?? [])])
      : undefined;
    const { content: edited, addedId, addedLine } = editTodoText(file.text, effectiveEdit, reservedIds);
    if (edited === file.text) return "ok";
    if (Buffer.byteLength(edited) > MAX_BYTES || !editableText(edited)) return "unsupported";
    if (!listsAsEdited(file.text, edited, effectiveEdit, addedId)) return "unsupported";
    let next = edited;
    // Stamping a file's first marker keeps a pre-adoption snapshot, whoever stamps it.
    let needsSnapshot = Boolean(addedId && options?.adopt);
    if (options?.adopt && options.adopt.adoptOthers !== false) {
      const adopted = adoptTodosText(edited, {
        before: file.text,
        existingIds: options.adopt.existingIds,
        otherFileIds: options.adopt.otherFileIds,
        isIndexedOwner: options.adopt.isIndexedOwner,
      });
      if (adopted.changed && Buffer.byteLength(adopted.content) <= MAX_BYTES && editableText(adopted.content)) {
        next = adopted.content;
        needsSnapshot = true;
      }
    }
    const afterTasks = parseTodoLines(next, "Todos file").tasks;
    const addedTask = effectiveEdit.type !== "add" ? undefined
      : effectiveEdit.after ? afterTasks.find((task) => task.line === addedLine) : afterTasks.at(-1);
    const addedMarker = addedTask?.marker;
    if (
      effectiveEdit.type === "add" &&
      effectiveEdit.noteId !== undefined &&
      (!addedMarker || addedMarker.id !== addedId || addedMarker.noteId !== effectiveEdit.noteId)
    ) {
      return "unsupported";
    }
    let [plannedInfo] = todoChanges(file.text, next, options?.adopt, {
      target: effectiveEdit.type === "add" ? { type: "add", line: effectiveEdit.after ? addedLine : undefined } : effectiveEdit,
    });
    if (options?.adopt && !plannedInfo && (effectiveEdit.type === "add" || (options.adopt.adoptOthers === false && !retired))) return "unsupported";
    // A tag the backend retired with a waiting edit is history's metadata, not a text edit.
    if (retired && plannedInfo?.kind === "todo.set" && (plannedInfo.changes ?? []).every((c) => ["text", "waiting", "waitOn", "snooze", "category"].includes(c.field)))
      plannedInfo = { ...plannedInfo, kind: "todo.meta" };
    options?.prepare?.();
    if (needsSnapshot && options?.adopt) {
      const canonicalRoot = canonicalizePath(options.adopt.projectRoot, options.adopt.homeDir);
      const snapshot = writePreAdoptionSnapshot(
        canonicalRoot,
        options.adopt.projectId,
        options.adopt.allowedRoots,
        options.adopt.relPath,
        file.text,
        options.adopt.homeDir,
      );
      if (snapshot.created) {
        createdSnapshot = {
          absPath: snapshot.absPath,
          canonicalRoot,
          allowedRoots: options.adopt.allowedRoots,
          homeDir: options.adopt.homeDir,
        };
      }
    }
    // Rule 3: write durable `stored` activity event BEFORE mutating the Markdown file.
    if (plannedInfo && plannedInfo.kind !== "todo.meta") {
      options?.beforeWriteLog?.(plannedInfo);
      loggedPlanned = plannedInfo;
    }
    atomicWrite(path, next, { expected: file.text, validate, beforeWrite: options?.beforeWrite });
    loggedPlanned = null;
    createdSnapshot = null;
    options?.snapshots?.record(listed, todosRevision(listed, next), next);
    if (plannedInfo) options?.onApplied?.(plannedInfo);
    return "ok";
  } catch (error) {
    if (loggedPlanned) {
      try {
        options?.onWriteAborted?.(loggedPlanned);
      } catch {
        // Best-effort settlement of an aborted app write.
      }
    }
    if (createdSnapshot) {
      rollbackPreAdoptionSnapshot(
        createdSnapshot.absPath,
        createdSnapshot.canonicalRoot,
        createdSnapshot.allowedRoots,
        file.text,
        createdSnapshot.homeDir,
      );
    }
    if (error instanceof TodoEditError) return error.code;
    if (error instanceof WriteConflictError) return "stale";
    if (error instanceof PathSafetyError) return "unsupported";
    throw error;
  }
}
