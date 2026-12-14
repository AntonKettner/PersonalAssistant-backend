import { applySheetOperation, type SheetOperation } from "../core/sheetOperation";
import { workChanges } from "../core/workChanges";
import { writePreAdoptionSnapshot } from "../core/fileMap";
import { adoptTodosText, rollbackPreAdoptionSnapshot } from "./adopt";
import { atomicWrite, PathSafetyError, WriteConflictError } from "../core/safety";
import { prepareSheetText, type SheetRefusal, SheetWriteError } from "../core/sheetFile";
import { parseTodoLines } from "./parser";
import { MAX_BYTES, readTodos, todosRevision } from "./todos";
import { type TodoEditAdoptOptions, type RevisionSnapshots, type TodoEditAppliedInfo } from "./todosEdit";

export type TodosFileResult =
  | { ok: true; revision: string; text?: string }
  | { ok: false; error: "stale" }
  | { ok: false; error: "unsupported"; reason: SheetRefusal | "not_editable" | "unreadable" };

export function todoFileChanges(before: string, after: string, submitted = after, op?: SheetOperation): TodoEditAppliedInfo[] {
  return workChanges("todo", before, after, { submitted, op }).map(row => ({
    itemId: row.itemId, kind: `todo.${row.action}`, text: row.text, changes: row.changes, relatedWishIds: row.relatedWishIds,
    ...(row.noteId ? { noteId: row.noteId } : {}),
    ...(row.status === "done" || row.status === "open" || row.status === "parked" || row.status === "partly"
      ? { status: row.status, done: row.status === "done" } : {}),
  }));
}

// Replaces the todos file at `path` (listed as `listed`) with the app's text if the file is still at `revision`.
export function writeTodosFile(
  path: string,
  listed: string,
  revision: string,
  sent: string | SheetOperation,
  validate: () => void,
  options?: {
    adopt?: TodoEditAdoptOptions;
    prepare?: () => void;
    beforeWrite?: (temp: string) => void;
    snapshots?: RevisionSnapshots;
    beforeWriteLog?: (planned: TodoEditAppliedInfo[]) => void;
    onWriteAborted?: (planned: TodoEditAppliedInfo[]) => void;
    onApplied?: (info: TodoEditAppliedInfo[]) => void;
  },
): TodosFileResult {
  let file: ReturnType<typeof readTodos>;
  try {
    file = readTodos(path);
  } catch {
    return { ok: false, error: "unsupported", reason: "unreadable" };
  }
  if (file === undefined || todosRevision(listed, file.text) !== revision) return { ok: false, error: "stale" };
  if (!file.editable) return { ok: false, error: "unsupported", reason: "not_editable" };
  let snapshot: string | undefined;
  let planned: TodoEditAppliedInfo[] | null = null;
  try {
    const adopt = options?.adopt;
    const before = typeof sent === "string" ? file.text : adoptTodosText(file.text, adopt).content;
    const submitted = typeof sent !== "string" ? applySheetOperation(before, "todos", sent) : prepareSheetText(file.text, sent, (text) => parseTodoLines(text, "Todos file"));
    if (submitted === file.text) return { ok: true, revision };
    const next = adoptTodosText(submitted, adopt).content;
    if (Buffer.byteLength(next) > MAX_BYTES) throw new SheetWriteError("too_large");
    const changes = todoFileChanges(before, next, submitted, typeof sent === "string" ? undefined : sent);
    options?.prepare?.();
    if (adopt && (before !== file.text || submitted !== next)) {
      const backup = writePreAdoptionSnapshot(adopt.projectRoot, adopt.projectId, adopt.allowedRoots, adopt.relPath, file.text, adopt.homeDir);
      if (backup.created) snapshot = backup.absPath;
    }
    const mutations = changes.filter(c => c.kind !== "todo.meta");
    if (mutations.length > 0) {
      options?.beforeWriteLog?.(mutations);
      planned = mutations;
    }
    atomicWrite(path, next, { expected: file.text, validate, beforeWrite: options?.beforeWrite });
    snapshot = undefined;
    planned = null;
    const nextRevision = todosRevision(listed, next);
    options?.snapshots?.record(listed, nextRevision, next);
    try {
      if (changes.length > 0) options?.onApplied?.(changes);
    } catch {
      // The file is written; a missing applied entry only leaves the log for the sweep to settle.
    }
    return { ok: true, revision: nextRevision, ...(next !== submitted ? { text: next } : {}) };
  } catch (error) {
    const adopt = options?.adopt;
    if (snapshot && adopt) rollbackPreAdoptionSnapshot(snapshot, adopt.projectRoot, adopt.allowedRoots, file.text, adopt.homeDir);
    if (planned) {
      try {
        options?.onWriteAborted?.(planned);
      } catch {
        // Best-effort settlement of an aborted app write.
      }
    }
    if (error instanceof SheetWriteError) return { ok: false, error: "unsupported", reason: error.reason };
    if (error instanceof WriteConflictError) return { ok: false, error: "stale" };
    if (error instanceof PathSafetyError) return { ok: false, error: "unsupported", reason: "not_editable" };
    throw error;
  }
}
