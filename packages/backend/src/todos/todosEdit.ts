import { canonicalizePath } from "@pa/shared/paths";
import { writePreAdoptionSnapshot } from "../core/fileMap";
import { atomicWrite, PathSafetyError, WriteConflictError } from "../core/safety";
import { adoptTodosText, rollbackPreAdoptionSnapshot, type IndexedOwnerMatch } from "./adopt";
import { lineEnding, parseTodoLines, survivingBlockStructure, type ParsedTask } from "./parser";
import { editableText, MAX_BYTES, readTodos, todosRevision, type TodosFile } from "./todos";

export type TodoEdit =
  | { type: "set"; line: number; current: string; done?: boolean; text?: string }
  | { type: "delete"; line: number; current: string }
  | { type: "add"; text: string };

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
    const line = `- [ ] ${oneLine(edit.text)}`;
    const last = tasks.reduce((max, task) => Math.max(max, (task.outerEndLine ?? task.endLine) - 1), -1);
    if (last < 0) {
      const gap = !source || /(?:^|\n)\r?\n$/.test(source) ? "" : source.endsWith("\n") ? newline : newline + newline;
      return `${source}${gap}${line}${newline}`;
    }
    if (lineEnding(lines[last] ?? "")) lines.splice(last + 1, 0, line + newline);
    else lines.splice(last, 1, `${lines[last]}${newline}`, line);
    return lines.join("");
  }
  const index = edit.line - 1;
  const original = lines[index] ?? "";
  const found = byIndex.get(index);
  if (!found || found.text !== edit.current) throw new TodoEditError("stale");
  if (edit.type === "delete") {
    lines.splice(index, 1);
    return lines.join("");
  }
  const box = edit.done === undefined ? found.box : edit.done ? "x" : " ";
  if (edit.text === undefined) {
    lines[index] = original.replace(/^(\uFEFF?[ \t]*[-*+] )\[[ xX]\]/, `$1[${box}]`);
    return lines.join("");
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
  return lines.join("");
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

export type SnapshotTask = { id: string | null; text: string; done: boolean };

// Bounded cache of recently served file revisions -> line-to-item snapshots, enabling per-item revision resolution when unrelated items change.
export function createRevisionSnapshots(maxEntries = 128) {
  const store = new Map<string, Map<number, SnapshotTask>>();
  return {
    record(listedPath: string, revision: string, text: string) {
      try {
        const { tasks } = parseTodoLines(text, "Todos file");
        const byLine = new Map<number, SnapshotTask>();
        for (const task of tasks) {
          byLine.set(task.line, { id: task.marker?.id ?? null, text: task.text, done: task.done });
        }
        const key = `${listedPath}\0${revision}`;
        store.delete(key);
        store.set(key, byLine);
        if (store.size > maxEntries) {
          const oldest = store.keys().next().value;
          if (oldest !== undefined) store.delete(oldest);
        }
      } catch {
        // Ignore unparseable files.
      }
    },
    lookup(listedPath: string, revision: string, line: number): SnapshotTask | undefined {
      return store.get(`${listedPath}\0${revision}`)?.get(line);
    },
  };
}

export type RevisionSnapshots = ReturnType<typeof createRevisionSnapshots>;

const typed = (text: string) => text.replace(/\s+/g, " ").trim();

// The list the new text shows is the old list with exactly this edit, so no edit changes what another line means.
export function listsAsEdited(before: string, after: string, edit: TodoEdit): boolean {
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
    expected.push({ done: false, indent: "", bullet: "-", itemId: null, noteId: null, text: typed(edit.text) });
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
  isIndexedOwner?: (id: string, text: string) => IndexedOwnerMatch;
};

export type TodoEditAppliedInfo = {
  itemId: string | null;
  kind: "todo.add" | "todo.set" | "todo.delete";
  text: string;
  done?: boolean;
};

// Writes one edit to the todos file at `path` (listed as `listed`) if it matches `revision` or per-item revision via snapshots.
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
    // Per-item revision check: if another item in the file changed, resolve this item by ID from the recorded revision snapshot.
    if ((edit.type === "set" || edit.type === "delete") && options?.snapshots) {
      const snap = options.snapshots.lookup(listed, revision, edit.line);
      if (!snap || !snap.id || snap.text !== edit.current) return "stale";
      try {
        const parsed = parseTodoLines(file.text, "Todos file");
        const matches = parsed.tasks.filter((t) => t.marker?.id === snap.id);
        if (matches.length !== 1) return "stale";
        const live = matches[0]!;
        if (live.text !== snap.text || live.done !== snap.done) return "stale";
        effectiveEdit = { ...edit, line: live.line };
      } catch {
        return "stale";
      }
    } else {
      return "stale";
    }
  }

  if (!file.editable) return "unsupported";
  let createdSnapshot: { absPath: string; canonicalRoot: string; allowedRoots: readonly string[]; homeDir?: string } | null = null;
  try {
    const beforeTasks = parseTodoLines(file.text, "Todos file").tasks;
    const targetBefore = effectiveEdit.type === "add" ? undefined : beforeTasks.find((t) => t.line === effectiveEdit.line);
    const edited = applyTodoEdit(file.text, effectiveEdit);
    if (edited === file.text) return "ok";
    if (Buffer.byteLength(edited) > MAX_BYTES || !editableText(edited)) return "unsupported";
    if (!listsAsEdited(file.text, edited, effectiveEdit)) return "unsupported";
    let next = edited;
    let needsSnapshot = false;
    if (options?.adopt) {
      const adopted = adoptTodosText(edited, {
        existingIds: options.adopt.existingIds,
        isIndexedOwner: options.adopt.isIndexedOwner,
      });
      if (adopted.changed && Buffer.byteLength(adopted.content) <= MAX_BYTES && editableText(adopted.content)) {
        next = adopted.content;
        needsSnapshot = true;
      }
    }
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
    atomicWrite(path, next, { expected: file.text, validate, beforeWrite: options?.beforeWrite });
    createdSnapshot = null;
    options?.snapshots?.record(listed, todosRevision(listed, next), next);
    if (options?.onApplied) {
      const afterTasks = parseTodoLines(next, "Todos file").tasks;
      if (effectiveEdit.type === "add") {
        const addedTask = afterTasks.at(-1);
        options.onApplied({
          itemId: addedTask?.marker?.id ?? null,
          kind: "todo.add",
          text: typed(effectiveEdit.text),
          done: false,
        });
      } else if (effectiveEdit.type === "delete") {
        options.onApplied({
          itemId: targetBefore?.marker?.id ?? null,
          kind: "todo.delete",
          text: targetBefore?.text ?? effectiveEdit.current,
        });
      } else {
        const updatedTask = afterTasks.find((t) => t.line === effectiveEdit.line);
        options.onApplied({
          itemId: updatedTask?.marker?.id ?? targetBefore?.marker?.id ?? null,
          kind: "todo.set",
          text: updatedTask?.text ?? (effectiveEdit.text !== undefined ? typed(effectiveEdit.text) : effectiveEdit.current),
          done: updatedTask?.done ?? effectiveEdit.done,
        });
      }
    }
    return "ok";
  } catch (error) {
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
