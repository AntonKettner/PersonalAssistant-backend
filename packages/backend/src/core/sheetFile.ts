import { editableText, MAX_BYTES } from "../todos/todos";

export type SheetRefusal = "too_large" | "malformed_text" | "new_marker" | "duplicate_marker" | "unparseable";

export class SheetWriteError extends Error {
  constructor(readonly reason: SheetRefusal) {
    super(reason);
  }
}

const BOM = "\uFEFF";
const splitLines = (text: string) => (text ? text.split(/(?<=\n)/) : []);
const withoutEnding = (line: string) => line.replace(/\r?\n$/, "");

// Gives the app's `\n` text the file's own BOM and line endings; a line kept from the old file keeps its own ending.
export function inFileStyle(existing: string | null, sent: string): string {
  const old = existing ?? "";
  const hadBom = old.startsWith(BOM);
  const oldLines = splitLines(hadBom ? old.slice(1) : old);
  const newLines = splitLines((sent.startsWith(BOM) ? sent.slice(1) : sent).replace(/\r\n/g, "\n"));
  const crlf = old.match(/\r\n/g)?.length ?? 0;
  const eol = crlf > (old.match(/\n/g)?.length ?? 0) - crlf ? "\r\n" : "\n";
  const same = (a: string, b: string) => withoutEnding(a) === withoutEnding(b) && a.endsWith("\n") === b.endsWith("\n");
  let head = 0;
  while (head < oldLines.length && head < newLines.length && same(oldLines[head]!, newLines[head]!)) head++;
  let tail = 0;
  while (
    tail < oldLines.length - head &&
    tail < newLines.length - head &&
    same(oldLines[oldLines.length - 1 - tail]!, newLines[newLines.length - 1 - tail]!)
  ) {
    tail++;
  }
  const oldEndings = new Map<string, string[]>();
  for (const line of oldLines.slice(head, oldLines.length - tail)) {
    if (line.endsWith("\n")) oldEndings.set(withoutEnding(line), [...(oldEndings.get(withoutEnding(line)) ?? []), line.endsWith("\r\n") ? "\r\n" : "\n"]);
  }
  const middle = newLines.slice(head, newLines.length - tail).map((line) => {
    if (!line.endsWith("\n")) return line;
    const body = line.slice(0, -1);
    return `${body}${oldEndings.get(body)?.shift() ?? eol}`;
  });
  const out = [...oldLines.slice(0, head), ...middle, ...oldLines.slice(oldLines.length - tail)].join("");
  return hadBom && out ? `${BOM}${out}` : out;
}

const PA_COMMENT_START = /<!--[ \t]*pa(?![\w-])/gi;

// Every PA comment in `text` (also malformed ones); an unclosed one runs to its line's end.
function paComments(text: string): Map<string, number> {
  const counts = new Map<string, number>();
  for (const match of text.matchAll(PA_COMMENT_START)) {
    const from = match.index + match[0].length;
    const lineEnd = text.slice(from).search(/\r?\n/);
    const close = text.indexOf("-->", from);
    const end = close >= 0 && (lineEnd < 0 || close < from + lineEnd) ? close + 3 : lineEnd < 0 ? text.length : from + lineEnd;
    const comment = text.slice(match.index, end);
    counts.set(comment, (counts.get(comment) ?? 0) + 1);
  }
  return counts;
}

// Refuses a whole-file write that is too big, not plain text, or adds, edits or copies a PA marker.
export function assertSheetText(existing: string | null, text: string): void {
  if (Buffer.byteLength(text) > MAX_BYTES) throw new SheetWriteError("too_large");
  if (!editableText(text)) throw new SheetWriteError("malformed_text");
  const before = paComments(existing ?? "");
  for (const [comment, count] of paComments(text)) {
    const had = before.get(comment) ?? 0;
    if (had === 0) throw new SheetWriteError("new_marker");
    if (count > had) throw new SheetWriteError("duplicate_marker");
  }
}

// The one way both sheet writes turn the app's text into file content: validate, restyle, re-check, parse.
export function prepareSheetText(existing: string | null, sent: string, parse: (text: string) => void): string {
  if (!editableText(sent)) throw new SheetWriteError("malformed_text");
  const next = inFileStyle(existing, sent);
  assertSheetText(existing, next);
  try {
    parse(next);
  } catch {
    throw new SheetWriteError("unparseable");
  }
  return next;
}

export type SheetItem = { id: string | null; text: string; status: string; note?: string | null };
// `id` is the PA id to log the change under: null when unmarked, already logged, or still on another line.
export type SheetChange<T> =
  | { type: "add"; after: T; id: string | null }
  | { type: "delete"; before: T; id: string | null }
  | { type: "set"; before: T; after: T; id: string | null };

// Pairs items only with the same PA id (or both unmarked): by unique id, then id and text, then order; a wrong pair only mislabels a log entry.
export function pairSheetItems<T extends SheetItem>(before: readonly T[], after: readonly T[]) {
  const count = (items: readonly T[]) => {
    const counts = new Map<string, number>();
    for (const { id } of items) if (id) counts.set(id, (counts.get(id) ?? 0) + 1);
    return counts;
  };
  const [beforeIds, afterIds] = [count(before), count(after)];
  const key = (item: T) => `${item.id ?? ""}\0${item.text}`;
  const pairOf = new Map<number, number>();
  const taken = new Set<number>();
  const pair = (index: number, match: number | undefined) => {
    if (match === undefined) return;
    pairOf.set(index, match);
    taken.add(match);
  };
  const unique = (id: string | null): id is string => id !== null && beforeIds.get(id) === 1 && afterIds.get(id) === 1;
  const byId = new Map(before.flatMap((item, at) => (unique(item.id) ? [[item.id, at] as const] : [])));
  after.forEach((item, index) => pair(index, unique(item.id) ? byId.get(item.id) : undefined));
  const byKey = new Map<string, number[]>();
  before.forEach((item, at) => {
    if (!taken.has(at)) byKey.set(key(item), [...(byKey.get(key(item)) ?? []), at]);
  });
  after.forEach((item, index) => {
    if (!pairOf.has(index)) pair(index, byKey.get(key(item))?.shift());
  });
  const unmarked = before.flatMap((item, at) => (taken.has(at) || item.id !== null ? [] : [at]));
  after.forEach((item, index) => {
    if (!pairOf.has(index) && item.id === null) pair(index, unmarked.shift());
  });
  return { pairOf, taken, unique, beforeIds, afterIds };
}

export function diffSheetItems<T extends SheetItem>(before: readonly T[], after: readonly T[]): SheetChange<T>[] {
  const { pairOf, taken, unique, beforeIds, afterIds } = pairSheetItems(before, after);
  const deleted = new Set<string>();
  const changes: SheetChange<T>[] = before.flatMap((item, at) => {
    if (taken.has(at)) return [];
    const id = item.id && !afterIds.has(item.id) && !deleted.has(item.id) ? item.id : null;
    if (id) deleted.add(id);
    return [{ type: "delete" as const, before: item, id }];
  });
  after.forEach((item, index) => {
    const at = pairOf.get(index);
    if (at === undefined) {
      changes.push({ type: "add", after: item, id: item.id && !beforeIds.has(item.id) && afterIds.get(item.id) === 1 ? item.id : null });
      return;
    }
    const prev = before[at]!;
    if (prev.text !== item.text || prev.status !== item.status || (prev.note ?? null) !== (item.note ?? null)) {
      changes.push({ type: "set", before: prev, after: item, id: unique(item.id) ? item.id : null });
    }
  });
  return changes;
}
