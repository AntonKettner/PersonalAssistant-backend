import { mergeItems, type MergeSelection } from "../core/mergeItems";
import { generateItemId } from "../core/markers";
import { atomicWrite, PathSafetyError, WriteConflictError } from "../core/safety";
import { diffSheetItems, prepareSheetText, type SheetRefusal, SheetWriteError } from "../core/sheetFile";
import { parseTodoLines, type ParsedTask } from "./parser";
import { readTodos, todosRevision } from "./todos";
import { type RevisionSnapshots, type TodoEditAppliedInfo } from "./todosEdit";

export type TodosFileResult =
  | { ok: true; revision: string }
  | { ok: false; error: "stale" }
  | { ok: false; error: "unsupported"; reason: SheetRefusal | "not_editable" | "unreadable" };

type Row = { id: string | null; text: string; status: string; note: string | null; task: ParsedTask };
const rows = (tasks: readonly ParsedTask[]): Row[] =>
  tasks.map((task) => ({ id: task.marker?.id ?? null, text: task.text, status: task.status, note: task.note, task }));

// The per-item log entries a whole-file write stands for; unmarked items get a fresh id like item edits do.
export function todoFileChanges(before: string, after: string): TodoEditAppliedInfo[] {
  let old: ParsedTask[];
  try {
    old = parseTodoLines(before, "Todos file").tasks;
  } catch {
    return [];
  }
  return diffSheetItems(rows(old), rows(parseTodoLines(after, "Todos file").tasks)).map((change): TodoEditAppliedInfo => {
    if (change.type === "delete") {
      return { itemId: change.id ?? generateItemId(), kind: "todo.delete", text: change.before.text };
    }
    const { task } = change.after;
    const noteId = task.marker?.noteId ? task.marker.noteId : undefined;
    if (change.type === "add") {
      return { itemId: change.id ?? generateItemId(), kind: "todo.add", text: task.text, status: task.status, done: task.done, ...(noteId === undefined ? {} : { noteId }) };
    }
    const statusChanged = change.before.status !== task.status;
    return {
      itemId: change.id ?? generateItemId(),
      kind: "todo.set",
      text: task.text,
      ...(statusChanged ? { status: task.status, done: task.done } : {}),
    };
  });
}

// Replaces the todos file at `path` (listed as `listed`) with the app's text if the file is still at `revision`.
export function writeTodosFile(
  path: string,
  listed: string,
  revision: string,
  sent: string | MergeSelection,
  validate: () => void,
  options?: {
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
  let planned: TodoEditAppliedInfo[] | null = null;
  try {
    const next = typeof sent !== "string" ? mergeItems(file.text, "todos", sent) : prepareSheetText(file.text, sent, (text) => parseTodoLines(text, "Todos file"));
    if (next === file.text) return { ok: true, revision };
    const changes = todoFileChanges(file.text, next);
    options?.prepare?.();
    if (changes.length > 0) {
      options?.beforeWriteLog?.(changes);
      planned = changes;
    }
    atomicWrite(path, next, { expected: file.text, validate, beforeWrite: options?.beforeWrite });
    planned = null;
    const nextRevision = todosRevision(listed, next);
    options?.snapshots?.record(listed, nextRevision, next);
    try {
      if (changes.length > 0) options?.onApplied?.(changes);
    } catch {
      // The file is written; a missing applied entry only leaves the log for the sweep to settle.
    }
    return { ok: true, revision: nextRevision };
  } catch (error) {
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
