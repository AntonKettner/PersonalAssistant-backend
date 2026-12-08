import { type TodoEdit } from "@pa/shared";
import { canonicalizePath } from "@pa/shared/paths";
import { writePreAdoptionSnapshot } from "../core/fileMap";
import { formatPaMarker, generateItemId } from "../core/markers";
import { atomicWrite, PathSafetyError, WriteConflictError } from "../core/safety";
import { adoptTodosText, rollbackPreAdoptionSnapshot, type IndexedOwnerMatch } from "./adopt";
import { lineEnding, parseTodoLines, survivingBlockStructure, type ParsedTask } from "./parser";
import { editableText, MAX_BYTES, readTodos, todoItemRevision, todosRevision, type TodosFile } from "./todos";

export type { TodoEdit } from "@pa/shared";

export class TodoEditError extends Error {
  constructor(readonly code: "stale" | "unsupported") {
    super(code);
  }
}

// A to-do is one task line; PA markers belong to the pipeline, so typed text can never start a comment.
function oneLine(text: string): string {
  const value = text.replace(/\s+/g, " ").trim();
  if (!value || value.includes("<!--")) throw new TodoEditError("unsupported");
  return value;
}

// Applies one edit to a todos file; the task it names must still be on its line with the same text.
export function applyTodoEdit(source: string, edit: TodoEdit): string {
  return editTodoText(source, edit).content;
}

function editTodoText(source: string, edit: TodoEdit, reservedIds?: ReadonlySet<string>): { content: string; addedId?: string } {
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
  if (edit.type === "add") {
    let line = `- [ ] ${oneLine(edit.text)}`;
    let addedId: string | undefined;
    if (edit.noteId !== undefined) {
      if (!Number.isSafeInteger(edit.noteId) || edit.noteId <= 0) throw new TodoEditError("unsupported");
      const used = new Set(reservedIds);
      for (const { marker } of tasks) if (marker?.id) used.add(marker.id);
      addedId = generateItemId(used);
      line += ` ${formatPaMarker(addedId, edit.noteId)}`;
    }
    const last = tasks.reduce((max, task) => Math.max(max, (task.outerEndLine ?? task.endLine) - 1), -1);
    if (last < 0) {
      const gap = !source || /(?:^|\n)\r?\n$/.test(source) ? "" : source.endsWith("\n") ? newline : newline + newline;
      return { content: `${source}${gap}${line}${newline}`, addedId };
    }
    if (lineEnding(lines[last] ?? "")) lines.splice(last + 1, 0, line + newline);
    else lines.splice(last, 1, `${lines[last]}${newline}`, line);
    return { content: lines.join(""), addedId };
  }
  const index = edit.line - 1;
  const original = lines[index] ?? "";
  const found = byIndex.get(index);
  if (!found || found.text !== edit.current) throw new TodoEditError("stale");
  if (edit.type === "delete") {
    lines.splice(index, 1);
    return { content: lines.join("") };
  }
  const box = edit.done === undefined ? found.box : edit.done ? "x" : " ";
  if (edit.text === undefined) {
    lines[index] = original.replace(/^(\uFEFF?[ \t]*[-*+] )\[[ xX]\]/, `$1[${box}]`);
    return { content: lines.join("") };
  }
  const nextText = oneLine(edit.text);
  const hasBreakContext = Boolean(found.hasHardBreak || found.hasContinuationLine);
  if (found.marker) {
    const bsMatch = hasBreakContext && /(?:^|[^\\])(?:\\\\)*\\$/.test(nextText) ? /([ \t]*\\)$/.exec(nextText) : null;
    const spaceBreak = !bsMatch && found.hasHardBreak && / {2,}$/.test(found.trailingSpaces) ? found.trailingSpaces : "";
    const body = bsMatch ? nextText.slice(0, -bsMatch[1]!.length) : nextText;
    const hardBreak = bsMatch ? bsMatch[1]! : spaceBreak;
    lines[index] = `${found.bom}${found.indent}${found.bullet} [${box}] ${body}${found.leadingSpaces}${found.marker.raw}${hardBreak}${found.ending}`;
  } else {
    const spaceBreak = found.hasHardBreak ? (/ {2,}$/.exec(found.bodyBeforeMarker)?.[0] ?? "") : "";
    lines[index] = `${found.bom}${found.indent}${found.bullet} [${box}] ${nextText}${spaceBreak}${found.ending}`;
  }
  return { content: lines.join("") };
}

// An editor's lease lasts this long after its last sign of use, so a left-open editor stops counting as open.
const EDIT_LEASE_MS = 5 * 60_000;

// Edit sessions of the To-dos view: begin opens a lease, touch and edits renew a live one, end releases it.
export function createTodoSessions(now: () => number = Date.now) {
  const leases = new Map<string, number>();
  const prune = () => {
    for (const [id, until] of leases) if (until <= now()) leases.delete(id);
  };
  return {
    begin(session: string): "ok" | "exists" {
      prune();
      if (leases.has(session)) return "exists";
      leases.set(session, now() + EDIT_LEASE_MS);
      return "ok";
    },
    renew(session: string): boolean {
      const until = leases.get(session);
      if (until === undefined || until <= now()) return false;
      leases.set(session, now() + EDIT_LEASE_MS);
      return true;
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

export type SnapshotTask = { id: string | null; text: string; done: boolean; uniqueTextDone: boolean };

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
          const tdKey = `${task.done ? 1 : 0}\0${task.text}`;
          counts.set(tdKey, (counts.get(tdKey) ?? 0) + 1);
        }
        const byLine = new Map<number, SnapshotTask>();
        for (const task of tasks) {
          const tdKey = `${task.done ? 1 : 0}\0${task.text}`;
          byLine.set(task.line, {
            id: task.marker?.id ?? null,
            text: task.text,
            done: task.done,
            uniqueTextDone: (counts.get(tdKey) ?? 0) === 1,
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
        done: task.done,
        indent: task.indent,
        bullet: task.bullet,
        itemId: task.marker?.id ?? null,
        noteId: task.marker?.noteId ?? null,
        text: task.text,
      },
    }));
  const [old, next] = [mapRows(oldParsed), mapRows(nextParsed)];
  const expected = old.map(({ row }) => row);
  if (edit.type === "add") {
    const itemId = edit.noteId === undefined ? null : addedId ?? next.at(-1)?.row.itemId;
    if (edit.noteId !== undefined && (!itemId || expected.some((row) => row.itemId === itemId))) return false;
    expected.push({ done: false, indent: "", bullet: "-", itemId: itemId ?? null, noteId: edit.noteId ?? null, text: typed(edit.text) });
  } else {
    const at = old.findIndex(({ line }) => line === edit.line);
    const row = expected[at];
    if (!row) return false;
    if (edit.type === "delete") expected.splice(at, 1);
    else expected[at] = { ...row, done: edit.done ?? row.done, text: edit.text === undefined ? row.text : typed(edit.text) };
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
};

export type TodoEditAppliedInfo = {
  itemId: string;
  kind: "todo.add" | "todo.set" | "todo.delete";
  text: string;
  done?: boolean;
  noteId?: number;
};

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
    if (edit.type === "set" || edit.type === "delete") {
      let resolvedLine: number | null = null;
      // 1. Check direct per-item revision hash against current tasks with a stable marker ID (unmarked tasks require whole-file revision or unique snapshot).
      try {
        const parsed = parseTodoLines(file.text, "Todos file");
        const directMatches = parsed.tasks.filter((t) => {
          if (!t.marker?.id) return false;
          return t.text === edit.current && todoItemRevision(listed, t.marker.id, t.done, t.text) === revision;
        });
        if (directMatches.length === 1) resolvedLine = directMatches[0]!.line;
      } catch {
        return "stale";
      }
      // 2. Fallback: look up `(listed, revision, edit.line)` in recorded snapshots and resolve by stable marker ID (or unique text+done in both snapshot and live file if unmarked).
      if (resolvedLine === null && options?.snapshots) {
        const snap = options.snapshots.lookup(listed, revision, edit.line);
        if (snap && snap.text === edit.current) {
          try {
            const parsed = parseTodoLines(file.text, "Todos file");
            const matches = snap.id
              ? parsed.tasks.filter((t) => t.marker?.id === snap.id && t.text === snap.text && t.done === snap.done)
              : snap.uniqueTextDone
                ? parsed.tasks.filter((t) => t.text === snap.text && t.done === snap.done)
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
  let createdSnapshot: { absPath: string; canonicalRoot: string; allowedRoots: readonly string[]; homeDir?: string } | null = null;
  let loggedPlanned: TodoEditAppliedInfo | null = null;
  try {
    const beforeTasks = parseTodoLines(file.text, "Todos file").tasks;
    const targetBefore = effectiveEdit.type === "add" ? undefined : beforeTasks.find((t) => t.line === effectiveEdit.line);
    const reservedIds = effectiveEdit.type === "add" && effectiveEdit.noteId !== undefined
      ? new Set([...(options?.adopt?.existingIds ?? []), ...(options?.adopt?.otherFileIds ?? [])])
      : undefined;
    const { content: edited, addedId } = editTodoText(file.text, effectiveEdit, reservedIds);
    if (edited === file.text) return "ok";
    if (Buffer.byteLength(edited) > MAX_BYTES || !editableText(edited)) return "unsupported";
    if (!listsAsEdited(file.text, edited, effectiveEdit, addedId)) return "unsupported";
    let next = edited;
    let needsSnapshot = false;
    if (options?.adopt) {
      const adopted = adoptTodosText(edited, {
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
    const addedMarker = effectiveEdit.type === "add" ? afterTasks.at(-1)?.marker : undefined;
    if (effectiveEdit.type === "add" && effectiveEdit.noteId !== undefined &&
      (!addedMarker || addedMarker.id !== addedId || addedMarker.noteId !== effectiveEdit.noteId)) return "unsupported";
    const plannedInfo: TodoEditAppliedInfo =
      effectiveEdit.type === "add"
        ? {
            itemId: addedMarker?.id ?? generateItemId(options?.adopt?.existingIds),
            kind: "todo.add",
            text: typed(effectiveEdit.text),
            done: false,
            ...(effectiveEdit.noteId === undefined ? {} : { noteId: effectiveEdit.noteId }),
          }
        : effectiveEdit.type === "delete"
          ? {
              itemId: targetBefore?.marker?.id ?? generateItemId(options?.adopt?.existingIds),
              kind: "todo.delete",
              text: targetBefore?.text ?? effectiveEdit.current,
            }
          : {
              itemId:
                afterTasks.find((t) => t.line === effectiveEdit.line)?.marker?.id ??
                targetBefore?.marker?.id ??
                generateItemId(options?.adopt?.existingIds),
              kind: "todo.set",
              text:
                afterTasks.find((t) => t.line === effectiveEdit.line)?.text ??
                (effectiveEdit.text !== undefined ? typed(effectiveEdit.text) : effectiveEdit.current),
              done: afterTasks.find((t) => t.line === effectiveEdit.line)?.done ?? effectiveEdit.done,
            };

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
    options?.beforeWriteLog?.(plannedInfo);
    loggedPlanned = plannedInfo;
    atomicWrite(path, next, { expected: file.text, validate, beforeWrite: options?.beforeWrite });
    loggedPlanned = null;
    createdSnapshot = null;
    options?.snapshots?.record(listed, todosRevision(listed, next), next);
    options?.onApplied?.(plannedInfo);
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
