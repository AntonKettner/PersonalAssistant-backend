import { join } from "node:path";
import { type TodoItem, type TodosProject } from "@pa/shared";
import { readRegularFile } from "../core/safety";
import { fencedLines } from "../ingest/openwhispr/executor";

// The same task lines and fences the meeting pipeline writes and can later tick off.
const TASK = /^- \[([ xX])\] ([^\r\n]+?)\s*$/;
const MARKER = /\s+<!-- pa:n(\d{1,15}) -->\s*$/;
export const MAX_BYTES = 1024 * 1024;

/** Names the file and the content a list was read from; an edit made against another revision is refused. */
export const todosRevision = (path: string, text: string) => Bun.CryptoHasher.hash("sha256", `${path}\0${text}`, "hex").slice(0, 16);

/** Text an edit writes back byte for byte: well-formed, no U+FFFD, and no lone CR (a break edits don't split on). */
export const editableText = (text: string) => text.isWellFormed() && !text.includes("\uFFFD") && !/\r(?!\n)/.test(text);

export type TodosFile = { text: string; editable: boolean };

/** Reads a todos file the one way the list and edits share; undefined when missing, throws when unreadable. */
export function readTodos(path: string): TodosFile | undefined {
  const bytes = readRegularFile(path, MAX_BYTES + 1);
  if (bytes === undefined) return undefined;
  if (bytes.length > MAX_BYTES) throw new Error("Todos file is too large");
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

/** The one reading of a line outside fences as a to-do, shared by the list and edits; null when it isn't one. */
export function taskLine(line: string) {
  const match = TASK.exec(line);
  if (!match?.[2]) return null;
  const tag = MARKER.exec(match[2]);
  const text = (tag ? match[2].slice(0, tag.index) : match[2]).trim();
  // A body that is only a meeting marker is the pipeline's empty to-do, never text to edit.
  if (!text || /^<!-- pa:n\d{1,15} -->$/.test(text)) return null;
  return { box: match[1] ?? " ", text, tag };
}

/** Task lines of a todos file; a trailing pa:n<id> marker names the meeting. Throws on an unclosed fence. */
export function parseTodos(source: string, meeting: (noteId: number) => TodoMeeting | null): TodoItem[] {
  const lines = source.split(/\r?\n/);
  const fenced = fencedLines(lines, "Todos file");
  return lines.flatMap((line, index) => {
    const task = fenced.has(index) ? null : taskLine(line);
    if (!task) return [];
    const { text, tag } = task;
    const noteId = tag ? Number(tag[1]) : null;
    const found = noteId === null ? null : meeting(noteId);
    return [{
      id: `${index + 1}:${text}`,
      line: index + 1,
      text,
      done: task.box !== " ",
      source: noteId === null ? null : { noteId, title: found?.title ?? null, createdAt: found?.createdAt ?? null },
    }];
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
