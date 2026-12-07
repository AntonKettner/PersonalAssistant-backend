import { fencedLines } from "../ingest/openwhispr/executor";
import { atomicWrite, PathSafetyError, WriteConflictError } from "../core/safety";
import { editableText, MAX_BYTES, parseTodos, readTodos, taskLine, todosRevision, type TodosFile } from "./todos";

export type TodoEdit =
  | { type: "set"; line: number; current: string; done?: boolean; text?: string }
  | { type: "delete"; line: number; current: string }
  | { type: "add"; text: string };

export class TodoEditError extends Error {
  constructor(readonly code: "stale" | "unsupported") {
    super(code);
  }
}

// A to-do is one task line; the meeting marker is the pipeline's, so typed text can never start one.
function oneLine(text: string): string {
  const value = text.replace(/\s+/g, " ").trim();
  if (!value || value.includes("<!--")) throw new TodoEditError("unsupported");
  return value;
}

/** Applies one edit to a todos file; the task it names must still be on its line with the same text. */
export function applyTodoEdit(source: string, edit: TodoEdit): string {
  // Each line keeps its own terminator, so every line the edit doesn't touch stays byte for byte.
  const lines = source ? source.split(/(?<=\n)/) : [];
  const newline = source.includes("\r\n") ? "\r\n" : "\n";
  const ending = (line: string) => /\r?\n$/.exec(line)?.[0] ?? "";
  let fenced: Set<number>;
  try {
    fenced = fencedLines(lines, "Todos file");
  } catch (error) {
    if (error instanceof PathSafetyError) throw new TodoEditError("unsupported");
    throw error;
  }
  const task = (index: number) => (fenced.has(index) ? null : taskLine(lines[index] ?? ""));
  if (edit.type === "add") {
    const line = `- [ ] ${oneLine(edit.text)}`;
    const last = lines.findLastIndex((_, index) => task(index) !== null);
    // The first task follows the file as is, one blank line after any text before it.
    if (last < 0) {
      const gap = !source || /(?:^|\n)\r?\n$/.test(source) ? "" : source.endsWith("\n") ? newline : newline + newline;
      return `${source}${gap}${line}${newline}`;
    }
    // After a final line without a terminator, the new line becomes the final one instead.
    if (ending(lines[last] ?? "")) lines.splice(last + 1, 0, line + newline);
    else lines.splice(last, 1, `${lines[last]}${newline}`, line);
    return lines.join("");
  }
  const index = edit.line - 1;
  const original = lines[index] ?? "";
  const found = task(index);
  if (!found || found.text !== edit.current) throw new TodoEditError("stale");
  const { box: current, tag } = found;
  if (edit.type === "delete") {
    lines.splice(index, 1);
    return lines.join("");
  }
  const box = edit.done === undefined ? current : edit.done ? "x" : " ";
  // A tick changes only the box, so the rest of the line stays byte for byte.
  if (edit.text === undefined) {
    lines[index] = original.replace(/^- \[[ xX]\]/, `- [${box}]`);
    return lines.join("");
  }
  const marker = tag ? tag[0].trimEnd() : "";
  lines[index] = `- [${box}] ${oneLine(edit.text)}${marker}${ending(original)}`;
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
  };
}

const rows = (text: string) =>
  parseTodos(text, () => null).map(({ line, done, source, text: item }) => ({ line, row: { done, noteId: source?.noteId ?? null, text: item } }));
const typed = (text: string) => text.replace(/\s+/g, " ").trim();

/** The list the new text shows is the old list with exactly this edit, so no edit changes what another line means. */
export function listsAsEdited(before: string, after: string, edit: TodoEdit): boolean {
  let old: ReturnType<typeof rows>;
  let next: ReturnType<typeof rows>;
  try {
    [old, next] = [rows(before), rows(after)];
  } catch {
    return false;
  }
  const expected = old.map(({ row }) => row);
  if (edit.type === "add") expected.push({ done: false, noteId: null, text: typed(edit.text) });
  else {
    const at = old.findIndex(({ line }) => line === edit.line);
    const row = expected[at];
    if (!row) return false;
    if (edit.type === "delete") expected.splice(at, 1);
    else expected[at] = { ...row, done: edit.done ?? row.done, text: edit.text === undefined ? row.text : typed(edit.text) };
  }
  return Bun.deepEquals(expected, next.map(({ row }) => row));
}

/** Writes one edit to the todos file at `path` (listed as `listed`) if it still has `revision`; a concurrent write makes it stale. */
export function writeTodoEdit(
  path: string,
  listed: string,
  revision: string,
  edit: TodoEdit,
  validate: () => void,
  options?: { prepare?: () => void; beforeWrite?: (temp: string) => void },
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
  try {
    const next = applyTodoEdit(file.text, edit);
    if (next === file.text) return "ok";
    // Every write leaves a file the list still shows editable, so typed text can't lock it.
    if (Buffer.byteLength(next) > MAX_BYTES || !editableText(next)) return "unsupported";
    if (!listsAsEdited(file.text, next, edit)) return "unsupported";
    options?.prepare?.();
    atomicWrite(path, next, { expected: file.text, validate, beforeWrite: options?.beforeWrite });
    return "ok";
  } catch (error) {
    if (error instanceof TodoEditError) return error.code;
    if (error instanceof WriteConflictError) return "stale";
    if (error instanceof PathSafetyError) return "unsupported";
    throw error;
  }
}
