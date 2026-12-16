import type { IndexedOwnerMatch } from "../todos/adopt";
import { parseTrailingMarker } from "./markers";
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

const plainLines = (text: string) => text.replace(/^\uFEFF/, "").split("\n").map((line) => line.replace(/\r$/, ""));

// The one run of whole lines `after` lacks from `before` (BOM and CRs dropped), or null when anything else changed.
export function deletedLines(before: string, after: string): { at: number; run: string[] } | null {
  const a = plainLines(before);
  const b = plainLines(after);
  if (b.length >= a.length) return null;
  let head = 0;
  while (head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  return head + tail === b.length ? { at: head, run: a.slice(head, a.length - tail) } : null;
}

export const sameRun = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((line, i) => line.replace(/\r$/, "") === b[i]!.replace(/\r$/, ""));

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

// Refuses a whole-file write that is too big, not plain text, or adds, edits or copies a PA marker other than a restorable one.
export function assertSheetText(existing: string | null, text: string, restorable?: (id: string) => boolean): void {
  if (Buffer.byteLength(text) > MAX_BYTES) throw new SheetWriteError("too_large");
  if (!editableText(text)) throw new SheetWriteError("malformed_text");
  const before = paComments(existing ?? "");
  for (const [comment, count] of paComments(text)) {
    const had = before.get(comment) ?? 0;
    const id = parseTrailingMarker(` ${comment}`).marker?.id;
    if (had === 0 && count === 1 && id && restorable?.(id)) continue;
    if (had === 0) throw new SheetWriteError("new_marker");
    if (count > had) throw new SheetWriteError("duplicate_marker");
  }
}

// The one way both sheet writes turn the app's text into file content: validate, restyle, re-check, parse.
export function prepareSheetText(existing: string | null, sent: string, parse: (text: string) => void, restorable?: (id: string) => boolean): string {
  if (!editableText(sent)) throw new SheetWriteError("malformed_text");
  const next = inFileStyle(existing, sent);
  assertSheetText(existing, next, restorable);
  try {
    parse(next);
  } catch {
    throw new SheetWriteError("unparseable");
  }
  return next;
}

type MarkedRow = { id: string | null; text: string; line: number; status: string; note: string | null };

export function pairSheetItems(before: readonly MarkedRow[], after: readonly MarkedRow[]) {
  const pairOf = new Map<number, number>();
  const taken = new Set<number>();
  const beforeIds = new Map<string, number>();
  for (const { id } of before) if (id) beforeIds.set(id, (beforeIds.get(id) ?? 0) + 1);

  function match(key: (row: MarkedRow) => string | null, inOrder = false) {
    const groups = new Map<string, { old: number[]; next: number[] }>();
    function add(row: MarkedRow, i: number, side: "old" | "next") {
      const k = key(row);
      if (k === null) return;
      if (!groups.has(k)) groups.set(k, { old: [], next: [] });
      groups.get(k)![side].push(i);
    }
    before.forEach((row, i) => { if (!taken.has(i)) add(row, i, "old"); });
    after.forEach((row, i) => { if (!pairOf.has(i)) add(row, i, "next"); });
    for (const { old, next } of groups.values()) {
      if (old.length !== next.length || (old.length > 1 && !inOrder)) continue;
      old.forEach((from, i) => {
        pairOf.set(next[i]!, from);
        taken.add(from);
      });
    }
  }

  match(row => row.id);
  if (taken.size < before.length && pairOf.size < after.length) {
    match(r => JSON.stringify([r.id, r.text, r.status, r.note]), true);
    match(r => JSON.stringify([r.id, r.text]));
    match(row => row.id);
    match(row => row.id ? null : "", true);
  }
  return { pairOf, taken, beforeIds };
}

export type OwnerMatcher = (id: string, text: string) => IndexedOwnerMatch;

// A missing or ambiguous indexed owner cannot pass its ID to a copy.
export function originalOwners(before: readonly MarkedRow[], counts: Map<string, number>, match?: OwnerMatcher) {
  const owners = new Map<string, number>();
  const indexed = new Set<string>();
  before.forEach(({ id, text }, i) => {
    if (!id) return;
    const result = match?.(id, text) ?? "unknown";
    if (result === "other_file") owners.set(id, -1);
    else if (counts.get(id)! > 1) {
      if (result === "owner") {
        owners.set(id, indexed.has(id) ? -1 : i);
        indexed.add(id);
      } else if (!owners.has(id)) owners.set(id, result === "unknown" ? i : -1);
    }
  });
  return owners;
}

export function markerOwners(before: MarkedRow[], draft: MarkedRow[], match?: OwnerMatcher) {
  const { pairOf, beforeIds } = pairSheetItems(before, draft);
  const owners = originalOwners(before, beforeIds, match);
  if (!owners.size) return owners;
  const destinations = new Map(Array.from(pairOf, ([to, from]) => [from, draft[to]!.line]));
  for (const [id, from] of owners) owners.set(id, destinations.get(from) ?? -1);
  return owners;
}
