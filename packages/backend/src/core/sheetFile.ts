import { editableText, MAX_BYTES } from "../todos/todos";

export type SheetRefusal = "too_large" | "malformed_text" | "new_marker" | "duplicate_marker" | "unparseable";

export class SheetWriteError extends Error {
  constructor(readonly reason: SheetRefusal) {
    super(reason);
  }
}

const BOM = "﻿";
const splitLines = (text: string) => (text ? text.split(/(?<=\n)/) : []);
const withoutEnding = (line: string) => line.replace(/\r?\n$/, "");

// Gives the app's `\n` text the file's own BOM and line endings; unchanged leading and trailing lines keep their exact bytes.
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
  const middle = newLines.slice(head, newLines.length - tail).map((line) => (line.endsWith("\n") ? `${line.slice(0, -1)}${eol}` : line));
  const out = [...oldLines.slice(0, head), ...middle, ...oldLines.slice(oldLines.length - tail)].join("");
  return hadBom && out ? `${BOM}${out}` : out;
}

const PA_COMMENT_START = /<!--[ \t]*pa(?![\w-])/gi;

// Every PA comment in `text` (also malformed ones); null when one is never closed.
function paComments(text: string): Map<string, number> | null {
  const counts = new Map<string, number>();
  for (const match of text.matchAll(PA_COMMENT_START)) {
    const end = text.indexOf("-->", match.index + match[0].length);
    if (end < 0) return null;
    const comment = text.slice(match.index, end + 3);
    counts.set(comment, (counts.get(comment) ?? 0) + 1);
  }
  return counts;
}

// Refuses a whole-file write that is too big, not plain text, or adds, edits or copies a PA marker.
export function assertSheetText(existing: string | null, text: string): void {
  if (Buffer.byteLength(text) > MAX_BYTES) throw new SheetWriteError("too_large");
  if (!editableText(text)) throw new SheetWriteError("malformed_text");
  const before = paComments(existing ?? "") ?? new Map<string, number>();
  const after = paComments(text);
  if (!after) throw new SheetWriteError("new_marker");
  for (const [comment, count] of after) {
    const had = before.get(comment) ?? 0;
    if (had === 0) throw new SheetWriteError("new_marker");
    if (count > had) throw new SheetWriteError("duplicate_marker");
  }
}

export type SheetItem = { id: string | null; text: string; status: string; note?: string | null };
export type SheetChange<T> =
  | { type: "add"; after: T }
  | { type: "delete"; before: T }
  | { type: "set"; before: T; after: T };

// Pairs items by unique PA id, then equal text, then order among unmarked ones; a wrong pair only mislabels a log entry.
export function diffSheetItems<T extends SheetItem>(before: readonly T[], after: readonly T[]): SheetChange<T>[] {
  const count = (items: readonly T[]) => {
    const counts = new Map<string, number>();
    for (const { id } of items) if (id) counts.set(id, (counts.get(id) ?? 0) + 1);
    return counts;
  };
  const [beforeIds, afterIds] = [count(before), count(after)];
  const unique = (id: string | null): id is string => id !== null && beforeIds.get(id) === 1 && afterIds.get(id) === 1;
  const pairOf = new Map<number, number>();
  const taken = new Set<number>();
  const byId = new Map(before.flatMap((item, index) => (unique(item.id) ? [[item.id, index] as const] : [])));
  after.forEach((item, index) => {
    const match = unique(item.id) ? byId.get(item.id) : undefined;
    if (match !== undefined) {
      pairOf.set(index, match);
      taken.add(match);
    }
  });
  const free = () => before.flatMap((item, index) => (taken.has(index) || unique(item.id) ? [] : [index]));
  const byText = new Map<string, number[]>();
  for (const at of free()) {
    const text = before[at]!.text;
    byText.set(text, [...(byText.get(text) ?? []), at]);
  }
  after.forEach((item, index) => {
    if (pairOf.has(index) || unique(item.id)) return;
    const match = byText.get(item.text)?.shift();
    if (match !== undefined) {
      pairOf.set(index, match);
      taken.add(match);
    }
  });
  // A marked item whose marker is gone was deleted, so only unmarked items pair by order.
  const leftBefore = free().filter((at) => before[at]!.id === null);
  after.forEach((item, index) => {
    if (pairOf.has(index) || unique(item.id)) return;
    const match = leftBefore.shift();
    if (match !== undefined) {
      pairOf.set(index, match);
      taken.add(match);
    }
  });
  const changes: SheetChange<T>[] = before.flatMap((item, index) => (taken.has(index) ? [] : [{ type: "delete" as const, before: item }]));
  after.forEach((item, index) => {
    const at = pairOf.get(index);
    if (at === undefined) {
      changes.push({ type: "add", after: item });
      return;
    }
    const prev = before[at]!;
    if (prev.text !== item.text || prev.status !== item.status || (prev.note ?? null) !== (item.note ?? null)) {
      changes.push({ type: "set", before: prev, after: item });
    }
  });
  return changes;
}
