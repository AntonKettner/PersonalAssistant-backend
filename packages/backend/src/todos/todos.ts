import { join } from "node:path";
import { type TodoItem, type TodosProject, type TodoStatus, type WishCoverage } from "@pa/shared";
import { readRegularFile } from "../core/safety";
import { markerCategory, markerWaiting, markerWaitOn, markerSnooze, type PaMarker } from "../core/markers";
import { fencedLines, parseTaskLine, parseTodoLines } from "./parser";

export const MAX_BYTES = 1024 * 1024;

// Ids of unmarked or duplicated tasks are `<line>:<text>`; marker ids never contain a colon.
const isMarkerId = (id: string) => !id.includes(":");

export class TodosTooLargeError extends Error {}

// Names the file and the content a list was read from; an edit made against another revision is refused unless per-item revision matches.
export const todosRevision = (path: string, text: string) => Bun.CryptoHasher.hash("sha256", `${path}\0${text}`, "hex").slice(0, 16);

// Per-item revision hash: unchanged when unrelated items in the same file are added, removed, or shifted.
export const todoItemRevision = (
  path: string,
  id: string,
  statusOrDone: TodoStatus | boolean,
  text: string,
  note: string | null = null,
  linkedWishIds: readonly string[] = [],
  wishCoverage: WishCoverage = "full",
  snoozedUntil: string | null = null,
  category: string | null = null,
  waitingOnUser = false,
  waitingOn: string | undefined = undefined,
) => {
  const status: TodoStatus = typeof statusOrDone === "boolean" ? (statusOrDone ? "done" : "open") : statusOrDone;
  const snooze = snoozedUntil ? `\0${snoozedUntil}` : "";
  const cat = category ? `\0cat=${category}` : "";
  return Bun.CryptoHasher.hash(
    "sha256",
    `${path}\0${id}\0${status}\0${text}\0${note ?? ""}\0${linkedWishIds.join(",")}\0${wishCoverage}${snooze}${cat}${waitingOnUser ? "\0waiting=1" : ""}${waitingOn !== undefined ? `\0waitOn=${waitingOn}` : ""}`,
    "hex",
  ).slice(0, 16);
};

// An older meeting to-do names who it waits on in a `[waiting on …]` tag in its words.
const LEGACY_WAIT_ON = /\[waiting on\b\s*([^\]\n]*?)\s*\]/i;

// Who a to-do waits on: its `waitOn=` token, else an older `[waiting on …]` tag in its words.
export const todoWaitOn = (marker: PaMarker | null | undefined, text: string): string | undefined =>
  markerWaitOn(marker) ?? LEGACY_WAIT_ON.exec(text)?.[1];

// Text an edit writes back byte for byte: well-formed, no U+FFFD, and no lone CR (a break edits don't split on).
export const editableText = (text: string) => text.isWellFormed() && !text.includes("\uFFFD") && !/\r(?!\n)/.test(text);

export type TodosFile = { text: string; editable: boolean };

// Reads a todos file the one way the list and edits share; undefined when missing, throws when unreadable.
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

// The plain text of the nearest `##`-or-deeper heading above each 1-based line (the `#` title names the file, not a topic).
function headingsByLine(source: string): (line: number) => string | null {
  const lines = source.split(/\r?\n/);
  const fenced = fencedLines(lines, "Todos file");
  const nearest: (string | null)[] = [];
  let current: string | null = null;
  lines.forEach((raw, index) => {
    const match = fenced.has(index) ? null : /^\uFEFF?#{2,6}\s+(.+?)(?:\s+#+)?\s*$/.exec(raw);
    if (match) current = match[1]!.replace(/(^|\s)[*_`]+|[*_`]+(?=\s|$)/g, "$1").trim() || null;
    else if (!fenced.has(index) && /^\uFEFF?#\s/.test(raw)) current = null;
    nearest.push(current);
  });
  return (line) => nearest[line - 1] ?? null;
}

// Task lines of a todos file (top-level and nested); a trailing PA marker names the item id and/or meeting. Throws on an unclosed fence.
export function parseTodos(source: string, meeting: (noteId: number) => TodoMeeting | null): TodoItem[] {
  const { tasks } = parseTodoLines(source, "Todos file");
  const headingOf = headingsByLine(source);
  const markerCounts = new Map<string, number>();
  for (const { marker } of tasks) {
    if (marker?.id) markerCounts.set(marker.id, (markerCounts.get(marker.id) ?? 0) + 1);
  }
  return tasks.map((task) => {
    const markerId = task.marker?.id ?? null;
    const id = markerId && markerCounts.get(markerId) === 1 ? markerId : `${task.line}:${task.text}`;
    const noteId = task.marker?.noteId ?? null;
    const otherSources = (task.marker?.extraTokens.find(t => t.startsWith("meetings="))?.slice(9).split(",") ?? [])
      .map(Number).filter(n => Number.isSafeInteger(n) && n > 0).map(id => {
        const info = meeting(id);
        return { noteId: id, title: info?.title ?? null, createdAt: info?.createdAt ?? null };
      });
    const found = noteId === null ? null : meeting(noteId);
    const snoozedUntil = markerSnooze(task.marker);
    const category = markerCategory(task.marker);
    const heading = headingOf(task.line);
    const waitingOn = todoWaitOn(task.marker, task.text);
    return {
      ...(snoozedUntil ? { snoozedUntil } : {}),
      ...(category ? { category } : {}),
      ...(markerWaiting(task.marker) ? { waitingOnUser: true } : {}),
      ...(waitingOn !== undefined ? { waitingOn } : {}),
      ...(heading ? { heading } : {}),
      id,
      line: task.line,
      text: task.text,
      status: task.status,
      done: task.done,
      note: task.note,
      linkedWishIds: task.marker?.wishIds ?? [],
      wishCoverage: task.marker?.wishCoverage ?? "full",
      ...(otherSources.length ? { otherSources } : {}),
      source: noteId === null ? null : { noteId, title: found?.title ?? null, createdAt: found?.createdAt ?? null },
    };
  });
}

type Project = {
  projectId: string;
  name: string;
  root: string;
  todosPath: string;
  todoFiles?: readonly string[];
  parentId?: string | null;
  parentOverride?: string | null;
};

// Reads every mapped todos file for each project; a file that can't be read is reported, never thrown.
export function listTodos<T extends Project>(projects: readonly T[], deps: {
  // The file to read and whether a symlink or write policy makes it read-only.
  target: (project: T, relPath?: string) => { path: string; redirected: boolean };
  read: (path: string) => TodosFile | undefined;
  meeting: (noteId: number) => TodoMeeting | null;
  onFileRead?: (listedPath: string, revision: string, text: string) => void;
  onMultiFileRead?: (primaryListedPath: string, primaryRevision: string, secondaryTexts: readonly string[]) => void;
}): TodosProject[] {
  return projects.map((project) => {
    const { projectId, name, root, todosPath } = project;
    const tree = project.parentId !== undefined || project.parentOverride !== undefined
      ? { parentId: project.parentId ?? null, parentOverride: project.parentOverride ?? null }
      : {};
    const primaryPath = join(root, todosPath);
    const none = { projectId, name, root, path: primaryPath, revision: null, editable: false, items: [], ...tree };
    const relPaths = project.todoFiles && project.todoFiles.length > 0
      ? [...new Set([todosPath, ...project.todoFiles])]
      : [todosPath];
    const multiFile = relPaths.length > 1;

    if (!multiFile) {
      try {
        const target = deps.target(project, todosPath);
        const file = deps.read(target.path);
        if (file === undefined) return { ...none, state: "missing" };
        const revision = todosRevision(primaryPath, file.text);
        deps.onFileRead?.(primaryPath, revision, file.text);
        return {
          projectId,
          name,
          root,
          path: primaryPath,
          state: "ready",
          revision,
          editable: file.editable && !target.redirected,
          items: parseTodos(file.text, deps.meeting),
          ...tree,
        };
      } catch {
        return { ...none, state: "unreadable" };
      }
    }

    const items: TodoItem[] = [];
    const seenAbs = new Set<string>();
    const secondaryTexts: string[] = [];
    let primaryRevision: string | null = null;
    let primaryEditable = false;
    let anyReady = false;
    let anyError = false;

    for (const relPath of relPaths) {
      const listedPath = join(root, relPath);
      const isPrimary = relPath === todosPath;
      try {
        const target = deps.target(project, relPath);
        if (seenAbs.has(target.path)) continue;
        seenAbs.add(target.path);
        const file = deps.read(target.path);
        if (file === undefined) continue;
        const fileRev = todosRevision(listedPath, file.text);
        deps.onFileRead?.(listedPath, fileRev, file.text);
        const fileEditable = file.editable && !target.redirected;
        if (isPrimary) {
          primaryRevision = fileRev;
          primaryEditable = fileEditable;
        }
        anyReady = true;
        const parsed = parseTodos(file.text, deps.meeting);
        for (const item of parsed) {
          if (!isPrimary) secondaryTexts.push(item.text);
          items.push({
            ...item,
            file: relPath,
            editable: fileEditable,
            // Only a marker id resolves a per-item revision; an unmarked row edits against its file revision.
            ...(isMarkerId(item.id)
              ? { itemRevision: todoItemRevision(listedPath, item.id, item.status, item.text, item.note, item.linkedWishIds, item.wishCoverage, item.snoozedUntil ?? null, item.category ?? null, item.waitingOnUser, item.waitingOn) }
              : {}),
            fileRevision: fileRev,
          });
        }
      } catch {
        anyError = true;
      }
    }

    if (!anyReady) return { ...none, state: anyError ? "unreadable" : "missing" };
    if (primaryRevision && secondaryTexts.length > 0) {
      deps.onMultiFileRead?.(primaryPath, primaryRevision, secondaryTexts);
    }
    return {
      projectId,
      name,
      root,
      path: primaryPath,
      state: "ready",
      revision: primaryRevision,
      editable: primaryEditable,
      items,
      ...tree,
    };
  });
}
