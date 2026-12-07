import { join } from "node:path";
import { type TodoItem, type TodosProject } from "@pa/shared";
import { readRegularFile } from "../core/safety";
import { parseTaskLine, parseTodoLines } from "./parser";

export const MAX_BYTES = 1024 * 1024;

export class TodosTooLargeError extends Error {}

/** Names the file and the content a list was read from; an edit made against another revision is refused. */
export const todosRevision = (path: string, text: string) => Bun.CryptoHasher.hash("sha256", `${path}\0${text}`, "hex").slice(0, 16);

/** Text an edit writes back byte for byte: well-formed, no U+FFFD, and no lone CR (a break edits don't split on). */
export const editableText = (text: string) => text.isWellFormed() && !text.includes("\uFFFD") && !/\r(?!\n)/.test(text);

export type TodosFile = { text: string; editable: boolean };

/** Reads a todos file the one way the list and edits share; undefined when missing, throws when unreadable. */
export function readTodos(path: string): TodosFile | undefined {
  const bytes = readRegularFile(path, MAX_BYTES + 1);
  if (bytes === undefined) return undefined;
  if (bytes.length > MAX_BYTES) throw new TodosTooLargeError("Todos file is too large");
  try {
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    return { text, editable: editableText(text) };
  } catch {
    return { text: bytes.toString("utf8"), editable: false };
  }
}

export type TodoMeeting = { title: string | null; createdAt: string | null };

// OpenWhispr stores note times as SQLite UTC ("YYYY-MM-DD HH:MM:SS"); the app wants an instant.
export const sqliteUtcToIso = (value: string | null) =>
  value && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(value) ? `${value.replace(" ", "T")}Z` : value;

export { parseTaskLine as taskLine };

/** Task lines of a todos file (top-level and nested); a trailing PA marker names the item id and/or meeting. Throws on an unclosed fence. */
export function parseTodos(source: string, meeting: (noteId: number) => TodoMeeting | null): TodoItem[] {
  const { tasks } = parseTodoLines(source, "Todos file");
  const seenIds = new Set<string>();
  return tasks.map((task) => {
    const markerId = task.marker?.id ?? null;
    const id = markerId && !seenIds.has(markerId) ? markerId : `${task.line}:${task.text}`;
    if (markerId) seenIds.add(markerId);
    const noteId = task.marker?.noteId ?? null;
    const found = noteId === null ? null : meeting(noteId);
    return {
      id,
      line: task.line,
      text: task.text,
      done: task.done,
      source: noteId === null ? null : { noteId, title: found?.title ?? null, createdAt: found?.createdAt ?? null },
    };
  });
}

type Project = { projectId: string; name: string; root: string; todosPath: string };

/** Reads every project's todos file; a file that can't be read is reported, never thrown. */
export function listTodos(projects: readonly Project[], deps: {
  /** The file to read and whether a symlink redirects it, which makes it read-only. */
  target: (project: Project) => { path: string; redirected: boolean };
  read: (path: string) => TodosFile | undefined;
  meeting: (noteId: number) => TodoMeeting | null;
}): TodosProject[] {
  return projects.map((project) => {
    const { projectId, name, root, todosPath } = project;
    const path = join(root, todosPath);
    const none = { projectId, name, root, path, revision: null, editable: false, items: [] };
    try {
      const target = deps.target(project);
      const file = deps.read(target.path);
      if (file === undefined) return { ...none, state: "missing" };
      return { projectId, name, root, path, state: "ready", revision: todosRevision(path, file.text),
        editable: file.editable && !target.redirected, items: parseTodos(file.text, deps.meeting) };
    } catch {
      return { ...none, state: "unreadable" };
    }
  });
}
