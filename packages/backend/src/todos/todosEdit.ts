import { canonicalizePath } from "@pa/shared/paths";
import { writePreAdoptionSnapshot } from "../core/fileMap";
import { atomicWrite, PathSafetyError, WriteConflictError } from "../core/safety";
import { adoptTodosText, rollbackPreAdoptionSnapshot, type AdoptionOwnershipUpdate } from "./adopt";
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

/** Applies one edit to a todos file; the task it names must still be on its line with the same text. */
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
    // The first task follows the file as is, one blank line after any text before it.
    if (last < 0) {
      const gap = !source || /(?:^|\n)\r?\n$/.test(source) ? "" : source.endsWith("\n") ? newline : newline + newline;
      return `${source}${gap}${line}${newline}`;
    }
    // After a final line without a terminator, the new line becomes the final one instead.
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
  // A tick changes only the box, so BOM, indent, bullet, text, marker, and trailing spaces stay byte for byte.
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

/** Edit sessions of the To-dos view: begin opens a lease, touch and edits renew a live one, end releases it. */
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
    /** Renews a live lease; false when the session ended or expired. */
    renew(session: string): boolean {
      const until = leases.get(session);
      if (until === undefined || until <= now()) return false;
      leases.set(session, now() + EDIT_LEASE_MS);
      return true;
    },
    end(session: string) {
      leases.delete(session);
    },
    /** True while any To-dos editor lease is live; silent adoption skips while editing. */
    hasActive(): boolean {
      prune();
      return leases.size > 0;
    },
  };
}

const typed = (text: string) => text.replace(/\s+/g, " ").trim();

/** The list the new text shows is the old list with exactly this edit, so no edit changes what another line means. */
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
  ownedTokensForNote?: (noteId: number) => readonly string[] | undefined;
  onOwnershipUpdate?: (updates: readonly AdoptionOwnershipUpdate[]) => void;
  existingIds?: ReadonlySet<string>;
};

/** Writes one edit to the todos file at `path` (listed as `listed`) if it still has `revision`; a concurrent write makes it stale. */
export function writeTodoEdit(
  path: string,
  listed: string,
  revision: string,
  edit: TodoEdit,
  validate: () => void,
  options?: { prepare?: () => void; beforeWrite?: (temp: string) => void; adopt?: TodoEditAdoptOptions },
): "ok" | "stale" | "unsupported" {
  let file: TodosFile | undefined;
  try {
    file = readTodos(path);
  } catch {
    return "unsupported";
  }
  if (file === undefined || todosRevision(listed, file.text) !== revision) return "stale";
  // The list's own rule: a file it shows read-only is never written.
  if (!file.editable) return "unsupported";
  let createdSnapshot: { absPath: string; canonicalRoot: string; allowedRoots: readonly string[]; homeDir?: string } | null = null;
  try {
    const edited = applyTodoEdit(file.text, edit);
    if (edited === file.text) return "ok";
    // Every write leaves a file the list still shows editable, so typed text can't lock it.
    if (Buffer.byteLength(edited) > MAX_BYTES || !editableText(edited)) return "unsupported";
    if (!listsAsEdited(file.text, edited, edit)) return "unsupported";
    let next = edited;
    let needsSnapshot = false;
    let ownershipUpdates: AdoptionOwnershipUpdate[] = [];
    if (options?.adopt) {
      const adopted = adoptTodosText(edited, {
        ownedTokensForNote: options.adopt.ownedTokensForNote,
        preEditText: file.text,
        existingIds: options.adopt.existingIds,
      });
      let adoptionApplied = !adopted.changed;
      if (adopted.changed && Buffer.byteLength(adopted.content) <= MAX_BYTES && editableText(adopted.content)) {
        next = adopted.content;
        needsSnapshot = true;
        adoptionApplied = true;
      }
      // Only promote legacy tokens to new IDs when the adopted output is actually written; always propagate revocations.
      ownershipUpdates = adoptionApplied
        ? adopted.ownershipUpdates
        : adopted.ownershipUpdates
            .filter((u) => u.revoke.length > 0)
            .map((u) => ({ noteId: u.noteId, revoke: u.revoke, replace: [] }));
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
    // Commit succeeded: never roll back the permanent pre-adoption snapshot if post-publish ownership updates fail.
    createdSnapshot = null;
    if (ownershipUpdates.length > 0) options?.adopt?.onOwnershipUpdate?.(ownershipUpdates);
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
