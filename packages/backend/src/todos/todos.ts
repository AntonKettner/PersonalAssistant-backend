import { join } from "node:path";
import { type TodoItem, type TodosProject } from "@pa/shared";

const TASK = /^\s*[-*] \[([ xX])\] (.+?)\s*$/;
const MARKER = /\s*<!-- pa:n(\d+) -->\s*$/;
const MAX_BYTES = 1024 * 1024;

export type TodoMeeting = { title: string | null; createdAt: string | null };

// OpenWhispr stores note times as SQLite UTC ("YYYY-MM-DD HH:MM:SS"); the app wants an instant.
export const sqliteUtcToIso = (value: string | null) =>
  value && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(value) ? `${value.replace(" ", "T")}Z` : value;

// Fenced code is never a task; an unclosed fence runs to the end of the file, as in CommonMark.
function fencedLines(lines: readonly string[]): Set<number> {
  const fenced = new Set<number>();
  let fence: string | null = null;
  lines.forEach((line, index) => {
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence === null && !marker) return;
    fenced.add(index);
    if (fence === null) fence = marker ?? null;
    else if (marker && marker[0] === fence[0] && marker.length >= fence.length && !line.trim().slice(marker.length)) fence = null;
  });
  return fenced;
}

/** Task lines of a todos file; a trailing pa:n<id> marker names the meeting the item came from. */
export function parseTodos(source: string, meeting: (noteId: number) => TodoMeeting | null): TodoItem[] {
  const lines = source.split(/\r?\n/);
  const fenced = fencedLines(lines);
  return lines.flatMap((line, index) => {
    const match = fenced.has(index) ? null : TASK.exec(line);
    if (!match?.[2]) return [];
    const tag = MARKER.exec(match[2]);
    const text = (tag ? match[2].slice(0, tag.index) : match[2]).trim();
    if (!text) return [];
    const noteId = tag ? Number(tag[1]) : null;
    const found = noteId === null ? null : meeting(noteId);
    return [{
      id: `${index + 1}:${text}`,
      line: index + 1,
      text,
      done: match[1] !== " ",
      source: noteId === null ? null : { noteId, title: found?.title ?? null, createdAt: found?.createdAt ?? null },
    }];
  });
}

type Project = { projectId: string; name: string; root: string; todosPath: string };

/** Reads every project's todos file; a file that can't be read is reported, never thrown. */
export function listTodos(projects: readonly Project[], deps: {
  resolve: (path: string, root: string) => string;
  read: (path: string, maxBytes: number) => string | undefined;
  meeting: (noteId: number) => TodoMeeting | null;
}): TodosProject[] {
  return projects.map(({ projectId, name, root, todosPath }) => {
    const path = join(root, todosPath);
    try {
      const text = deps.read(deps.resolve(path, root), MAX_BYTES + 1);
      if (text === undefined) return { projectId, name, root, path, state: "missing", items: [] };
      if (Buffer.byteLength(text) > MAX_BYTES) throw new Error("Todos file is too large");
      return { projectId, name, root, path, state: "ready", items: parseTodos(text, deps.meeting) };
    } catch {
      return { projectId, name, root, path, state: "unreadable", items: [] };
    }
  });
}
